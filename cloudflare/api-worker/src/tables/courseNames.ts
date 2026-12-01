import type { Ctx } from '../core/context'
import { ApiError, raise, SqlState } from '../core/errors'
import { writeEventLog } from '../core/eventLog'
import { charLength, normalizeSearch } from '../core/normalize'
import { normalizeCourseDisplay } from '../domain/catalog/courses'
import {
  COURSE_NAME_SOURCES, COURSE_NAME_STATUSES, COURSE_TERM_POLICIES,
  type CourseNameStatus, type CourseTermPolicy,
} from '../domain/schedule/types'

/**
 * Write helpers for `course_names`, the approved course catalogue. Every
 * insert, update and delete of this table goes through here, because this is
 * where the original table triggers live:
 *
 *  - `course_names_normalize` (BEFORE INSERT OR UPDATE OF name) → `normalize_course_name_fields`
 *  - `course_names_set_updated_at` (BEFORE UPDATE) → `set_updated_at`
 *  - `prevent_course_name_alias_collision` (BEFORE INSERT OR UPDATE OF name, normalized_name, status)
 *  - `course_names_capture_event` (AFTER INSERT OR UPDATE OR DELETE) → `capture_course_name_event`
 *  - `course_names_enforce_term_rules` (AFTER UPDATE OF name, normalized_name, term_policy) → `enforce_course_name_term_rules`
 *
 * `UPDATE OF col` triggers fired when `col` was in the statement's SET list,
 * even if the value did not change: in `updateCourseName`, a key present in
 * the patch is a column in the SET list.
 */

export interface CourseNameRow {
  id: string
  name: string
  normalized_name: string
  status: CourseNameStatus
  source: string
  created_by: string | null
  created_at: string
  updated_at: string
  term_policy: CourseTermPolicy
}

export interface CourseNameInsert {
  /** Defaults to a new id. */
  id?: string
  /** Display-normalized by the trigger; NULL is rejected as `invalid_course_name`. */
  name: string | null
  /** Ignored: the trigger always derives it from `name`. Accepted so callers can mirror the original INSERT. */
  normalized_name?: string
  status?: CourseNameStatus
  source?: string
  created_by?: string | null
  term_policy?: CourseTermPolicy
}

/** The columns an UPDATE may set. A key that is present is in the SET list. */
export interface CourseNamePatch {
  name?: string | null
  normalized_name?: string
  status?: CourseNameStatus
  source?: string
  created_by?: string | null
  term_policy?: CourseTermPolicy
}

export function getCourseName(ctx: Ctx, id: string): CourseNameRow | undefined {
  return ctx.db.get<CourseNameRow>('SELECT * FROM course_names WHERE id = ?', id)
}

export function getCourseNameByNormalizedName(ctx: Ctx, normalizedName: string): CourseNameRow | undefined {
  return ctx.db.get<CourseNameRow>('SELECT * FROM course_names WHERE normalized_name = ?', normalizedName)
}

/** `normalize_course_name_fields`. */
function normalizeCourseNameFields(row: CourseNameRow, name: string | null): void {
  row.name = normalizeCourseDisplay(name)
  const length = charLength(row.name)
  if (length < 2 || length > 120) raise(SqlState.check, 'invalid_course_name')
  row.normalized_name = normalizeSearch(row.name)
}

/** `prevent_course_name_alias_collision`: a live course name may not equal another course's alias. */
function preventCourseNameAliasCollision(ctx: Ctx, row: CourseNameRow): void {
  if (row.status === 'merged') return
  const collision = ctx.db.get(
    'SELECT 1 FROM course_name_aliases WHERE normalized_alias = ? AND course_name_id <> ?',
    row.normalized_name, row.id,
  )
  if (collision) raise(SqlState.unique, 'course_name_conflicts_with_alias')
}

function checkConstraint(name: string): never {
  raise(SqlState.check, 'new row violates check constraint', { details: name })
}

/** Table constraints, checked after the BEFORE triggers (unique and foreign keys are left to SQLite). */
function assertCourseNameConstraints(row: CourseNameRow): void {
  if (row.name === null) raise(SqlState.notNull, 'null value in column "name" of relation "course_names" violates not-null constraint')
  if (row.status === null) raise(SqlState.notNull, 'null value in column "status" of relation "course_names" violates not-null constraint')
  if (row.term_policy === null) raise(SqlState.notNull, 'null value in column "term_policy" of relation "course_names" violates not-null constraint')
  const length = charLength(row.name)
  if (length < 2 || length > 120) checkConstraint('course_names_name_check')
  if (!(COURSE_NAME_SOURCES as readonly string[]).includes(row.source)) checkConstraint('course_names_source_check')
  if (!(COURSE_NAME_STATUSES as readonly string[]).includes(row.status)) {
    raise(SqlState.invalidText, `invalid input value for enum public.course_name_status: "${row.status}"`)
  }
  if (!(COURSE_TERM_POLICIES as readonly string[]).includes(row.term_policy)) {
    raise(SqlState.invalidText, `invalid input value for enum public.course_term_policy: "${row.term_policy}"`)
  }
}

function duplicateNormalizedName(): ApiError {
  return new ApiError(SqlState.unique, 'duplicate key value violates unique constraint "course_names_normalized_name_key"', {
    details: 'course_names_normalized_name_key',
  })
}

/** `capture_course_name_event`. */
function captureCourseNameEvent(ctx: Ctx, operation: 'INSERT' | 'UPDATE' | 'DELETE', oldRow: CourseNameRow | null, newRow: CourseNameRow | null): void {
  const row = (operation === 'DELETE' ? oldRow : newRow) as CourseNameRow
  if (operation === 'UPDATE' && oldRow && newRow && oldRow.name === newRow.name && oldRow.status === newRow.status) return
  const eventName = operation === 'INSERT' ? 'course_catalog_entry_created'
    : operation === 'DELETE' ? 'course_catalog_entry_deleted' : 'course_catalog_entry_updated'
  writeEventLog(ctx, {
    category: 'audit', name: eventName, actorId: ctx.userId ?? row.created_by, subjectId: null,
    targetType: 'course_name', targetId: row.id, result: 'succeeded',
    metadata: operation === 'UPDATE' && oldRow && newRow
      ? { old_name: oldRow.name, new_name: newRow.name, old_status: oldRow.status, new_status: newRow.status }
      : {},
  })
}

/** `enforce_course_name_term_rules`: a policy change may not strand sections in the wrong term. */
function enforceCourseNameTermRules(ctx: Ctx, row: CourseNameRow): void {
  if (row.term_policy === 'full_year'
    && ctx.db.get(`SELECT 1 FROM classes WHERE course_name_id = ? AND default_academic_term <> 'full_year'`, row.id)) {
    raise(SqlState.check, 'full_year_course_has_semester_sections')
  }
  if (row.term_policy === 'semester'
    && ctx.db.get(`SELECT 1 FROM classes WHERE course_name_id = ? AND default_academic_term = 'full_year'`, row.id)) {
    raise(SqlState.check, 'half_credit_course_has_full_year_sections')
  }
}

export interface CourseNameUpsertResult {
  row: CourseNameRow
  /** False when the row already existed and the conflict update ran instead. */
  inserted: boolean
}

export interface CourseNameInsertOptions {
  /**
   * `ON CONFLICT (normalized_name) DO UPDATE SET ...`. Receives the existing
   * row and the proposed row (`excluded`, after the BEFORE INSERT triggers)
   * and returns the SET list. Without it a duplicate raises 23505.
   */
  onConflictNormalizedName?: (existing: CourseNameRow, excluded: CourseNameRow) => CourseNamePatch
}

/**
 * Inserts a course name. The BEFORE INSERT triggers normalize the name and
 * reject a name that is another course's alias; then the row is inserted or,
 * with `onConflictNormalizedName`, the existing row with the same normalized
 * name is updated (firing the UPDATE triggers, not the INSERT ones).
 */
export function insertCourseName(ctx: Ctx, input: CourseNameInsert, options: CourseNameInsertOptions = {}): CourseNameUpsertResult {
  const row: CourseNameRow = {
    id: input.id ?? ctx.newId(),
    name: '',
    normalized_name: input.normalized_name ?? '',
    status: input.status ?? 'active',
    source: input.source ?? 'user',
    created_by: input.created_by ?? null,
    created_at: ctx.now,
    updated_at: ctx.now,
    term_policy: input.term_policy ?? 'full_year',
  }
  normalizeCourseNameFields(row, input.name)
  preventCourseNameAliasCollision(ctx, row)
  assertCourseNameConstraints(row)

  const existing = getCourseNameByNormalizedName(ctx, row.normalized_name)
  if (existing) {
    if (!options.onConflictNormalizedName) throw duplicateNormalizedName()
    const updated = updateCourseName(ctx, existing.id, options.onConflictNormalizedName(existing, row)) as CourseNameRow
    return { row: updated, inserted: false }
  }
  ctx.db.run(
    `INSERT INTO course_names (id, name, normalized_name, status, source, created_by, created_at, updated_at, term_policy)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    row.id, row.name, row.normalized_name, row.status, row.source, row.created_by, row.created_at, row.updated_at, row.term_policy,
  )
  captureCourseNameEvent(ctx, 'INSERT', null, row)
  return { row, inserted: true }
}

/**
 * Updates one course name and returns the new row, or undefined when it does
 * not exist. Only keys present in `patch` are written, and they decide which
 * `UPDATE OF` triggers fire.
 */
export function updateCourseName(ctx: Ctx, id: string, patch: CourseNamePatch): CourseNameRow | undefined {
  const old = getCourseName(ctx, id)
  if (!old) return undefined
  const next: CourseNameRow = { ...old }
  if (patch.normalized_name !== undefined) next.normalized_name = patch.normalized_name
  if (patch.status !== undefined) next.status = patch.status
  if (patch.source !== undefined) next.source = patch.source
  if (patch.created_by !== undefined) next.created_by = patch.created_by
  if (patch.term_policy !== undefined) next.term_policy = patch.term_policy

  // BEFORE triggers, in name order.
  if ('name' in patch) normalizeCourseNameFields(next, patch.name ?? null)
  next.updated_at = ctx.now
  if ('name' in patch || 'normalized_name' in patch || 'status' in patch) preventCourseNameAliasCollision(ctx, next)
  assertCourseNameConstraints(next)
  if (next.normalized_name !== old.normalized_name && getCourseNameByNormalizedName(ctx, next.normalized_name)) {
    throw duplicateNormalizedName()
  }

  ctx.db.run(
    `UPDATE course_names SET name = ?, normalized_name = ?, status = ?, source = ?, created_by = ?, updated_at = ?, term_policy = ?
     WHERE id = ?`,
    next.name, next.normalized_name, next.status, next.source, next.created_by, next.updated_at, next.term_policy, id,
  )

  // AFTER triggers, in name order.
  captureCourseNameEvent(ctx, 'UPDATE', old, next)
  if ('name' in patch || 'normalized_name' in patch || 'term_policy' in patch) enforceCourseNameTermRules(ctx, next)
  return next
}

/**
 * Deletes one course name. Sections reference it with `ON DELETE RESTRICT`,
 * so the delete fails (23001) while any class uses it. Its aliases cascade
 * (they had no delete trigger). Returns whether a row was deleted.
 */
export function deleteCourseName(ctx: Ctx, id: string): boolean {
  const old = getCourseName(ctx, id)
  if (!old) return false
  if (ctx.db.get('SELECT 1 FROM classes WHERE course_name_id = ?', id)) {
    // restrict_violation: Postgres reports ON DELETE RESTRICT with its own SQLSTATE, not 23503.
    raise('23001', 'update or delete on table "course_names" violates RESTRICT setting of foreign key constraint "classes_course_name_id_fkey" on table "classes"', {
      details: 'classes_course_name_id_fkey',
    })
  }
  ctx.db.run('DELETE FROM course_names WHERE id = ?', id)
  captureCourseNameEvent(ctx, 'DELETE', old, null)
  return true
}

import type { Ctx } from '../core/context'
import { raise, SqlState } from '../core/errors'
import { writeEventLog } from '../core/eventLog'
import { isAdmin } from '../core/guards'
import { charLength, normalizeSearch } from '../core/normalize'
import { specialCourseTeacherNotApplicable } from '../domain/catalog/courses'
import { queueClassMeetingSlotsValidation } from '../domain/schedule/conflicts'
import { normalizeTeacherLastName } from '../domain/schedule/teacher'
import { termDiffers } from '../domain/schedule/terms'
import { ACADEMIC_TERMS, CLASS_STATUSES, type AcademicTerm, type ClassStatus, type CourseTermPolicy } from '../domain/schedule/types'
import { captureEnrollmentEvent, type EnrollmentRow } from './classEnrollments'

/**
 * Write helpers for `classes`, the shared sections (course + teacher +
 * default term and pattern). Every insert, update and delete of this table
 * goes through here, because this is where the original triggers live.
 * BEFORE triggers, in the order they fired (by name):
 *
 *  - `classes_enforce_term_rules` (INSERT OR UPDATE OF course_name_id, default_academic_term)
 *    → `enforce_class_term_rules`: only administrators change a section's term
 *    (`class_term_locked`), and the term must fit the course's `term_policy`.
 *  - `classes_normalize_section` (INSERT OR UPDATE OF teacher_last_name)
 *    → `normalize_class_section_fields`: `normalize_teacher_last_name` plus the search form.
 *  - `classes_set_updated_at` (UPDATE) → `set_updated_at`.
 *  - `force_special_course_teacher_na` (INSERT OR UPDATE OF course_name_id, teacher_last_name,
 *    normalized_teacher_last_name): Lunch and Study Hall teachers are always `N/A`.
 *
 * AFTER triggers:
 *
 *  - `classes_capture_event` (INSERT OR UPDATE OR DELETE) → `capture_class_event`.
 *  - `validate_slots_after_class_change` (deferred constraint trigger, INSERT OR UPDATE OF status)
 *    → `validate_class_has_meeting_slots`: an active class needs a default slot at commit.
 *
 * In `updateClass`, a key present in the patch is a column in the statement's
 * SET list and decides which `UPDATE OF` triggers fire.
 */

export interface ClassRow {
  id: string
  teacher_last_name: string
  normalized_teacher_last_name: string
  default_academic_term: AcademicTerm
  /** 0 or 1. */
  is_double_period: number
  status: ClassStatus
  created_by: string | null
  created_at: string
  updated_at: string
  course_name_id: string
}

export interface ClassInsert {
  id?: string
  course_name_id: string | null
  /** Normalized by the trigger; invalid names raise `invalid_teacher_last_name`. */
  teacher_last_name: string | null
  /** Ignored: the trigger always derives it from the teacher name. */
  normalized_teacher_last_name?: string
  default_academic_term?: AcademicTerm | null
  is_double_period?: boolean
  status?: ClassStatus
  created_by?: string | null
}

/** The columns an UPDATE may set. A key that is present is in the SET list. */
export interface ClassPatch {
  course_name_id?: string
  teacher_last_name?: string | null
  normalized_teacher_last_name?: string
  default_academic_term?: AcademicTerm | null
  is_double_period?: boolean
  status?: ClassStatus
  created_by?: string | null
}

interface DraftClass extends Omit<ClassRow, 'course_name_id' | 'default_academic_term'> {
  course_name_id: string | null
  default_academic_term: AcademicTerm | null
}

export function getClass(ctx: Ctx, id: string): ClassRow | undefined {
  return ctx.db.get<ClassRow>('SELECT * FROM classes WHERE id = ?', id)
}

/** `enforce_class_term_rules`. */
function enforceClassTermRules(ctx: Ctx, old: ClassRow | null, row: DraftClass): void {
  if (old && old.default_academic_term !== row.default_academic_term && !isAdmin(ctx, ctx.userId)) {
    raise(SqlState.check, 'class_term_locked')
  }
  const policy = row.course_name_id === null ? undefined
    : ctx.db.value<CourseTermPolicy>('SELECT term_policy FROM course_names WHERE id = ?', row.course_name_id)
  const term = row.default_academic_term
  if (policy === 'full_year' && termDiffers(term, 'full_year')) raise(SqlState.check, 'full_year_course_requires_full_year')
  if (policy === 'semester' && term === 'full_year') raise(SqlState.check, 'half_credit_course_requires_semester')
  if ((policy === 'variable_credit' || policy === 'versioned') && term !== null && !(ACADEMIC_TERMS as readonly string[]).includes(term)) {
    raise(SqlState.check, 'course_version_term_required')
  }
}

/** `normalize_class_section_fields`. */
function normalizeClassSectionFields(row: DraftClass, teacherLastName: string | null): void {
  row.teacher_last_name = normalizeTeacherLastName(teacherLastName)
  row.normalized_teacher_last_name = normalizeSearch(row.teacher_last_name)
}

/** `force_special_course_teacher_na`. */
function forceSpecialCourseTeacherNa(ctx: Ctx, row: DraftClass): void {
  if (specialCourseTeacherNotApplicable(ctx, row.course_name_id)) {
    row.teacher_last_name = 'N/A'
    row.normalized_teacher_last_name = normalizeSearch('N/A')
  }
}

function assertClassConstraints(row: DraftClass): asserts row is ClassRow {
  if (row.course_name_id === null) raise(SqlState.notNull, 'null value in column "course_name_id" of relation "classes" violates not-null constraint')
  if (row.default_academic_term === null) {
    raise(SqlState.notNull, 'null value in column "default_academic_term" of relation "classes" violates not-null constraint')
  }
  if (!(ACADEMIC_TERMS as readonly string[]).includes(row.default_academic_term)) {
    raise(SqlState.invalidText, `invalid input value for enum public.academic_term: "${row.default_academic_term}"`)
  }
  if (!(CLASS_STATUSES as readonly string[]).includes(row.status)) {
    raise(SqlState.invalidText, `invalid input value for enum public.class_status: "${row.status}"`)
  }
  const length = charLength(row.teacher_last_name)
  if (length < 2 || length > 120) raise(SqlState.check, 'new row violates check constraint', { details: 'classes_teacher_name_check' })
}

const TRACKED_FIELDS = ['course_name_id', 'teacher_last_name', 'default_academic_term', 'is_double_period', 'status'] as const

/** `capture_class_event`. */
function captureClassEvent(ctx: Ctx, operation: 'INSERT' | 'UPDATE' | 'DELETE', oldRow: ClassRow | null, newRow: ClassRow | null): void {
  let eventName: string
  let actorId: string | null
  let changedFields: (string | null)[] = []
  if (operation === 'DELETE' && oldRow) {
    eventName = 'class_deleted'
    actorId = ctx.userId ?? oldRow.created_by
  } else if (operation === 'INSERT' && newRow) {
    eventName = 'class_created'
    actorId = ctx.userId ?? newRow.created_by
  } else if (oldRow && newRow) {
    actorId = ctx.userId ?? newRow.created_by ?? oldRow.created_by
    if (TRACKED_FIELDS.every((field) => oldRow[field] === newRow[field])) return
    eventName = newRow.status === 'merged' && oldRow.status !== 'merged' ? 'class_merged' : 'class_updated'
    changedFields = TRACKED_FIELDS.map((field) => (oldRow[field] === newRow[field] ? null : field))
  } else {
    return
  }
  const row = (newRow ?? oldRow) as ClassRow
  writeEventLog(ctx, {
    category: 'audit', name: eventName, actorId, subjectId: null, targetType: 'class', targetId: row.id,
    result: 'succeeded', metadata: { changed_fields: changedFields },
  })
}

/**
 * Inserts a section. The term rule, teacher normalization and the Lunch /
 * Study Hall `N/A` rule run first; the class must have default slots by
 * commit (insert them with `insertClassMeetingSlots`).
 */
export function insertClass(ctx: Ctx, input: ClassInsert): ClassRow {
  const draft: DraftClass = {
    id: input.id ?? ctx.newId(),
    teacher_last_name: '',
    normalized_teacher_last_name: '',
    default_academic_term: input.default_academic_term === undefined ? 'full_year' : input.default_academic_term,
    is_double_period: input.is_double_period ? 1 : 0,
    status: input.status ?? 'active',
    created_by: input.created_by ?? null,
    created_at: ctx.now,
    updated_at: ctx.now,
    course_name_id: input.course_name_id,
  }
  enforceClassTermRules(ctx, null, draft)
  normalizeClassSectionFields(draft, input.teacher_last_name)
  forceSpecialCourseTeacherNa(ctx, draft)
  assertClassConstraints(draft)
  const row: ClassRow = draft
  ctx.db.run(
    `INSERT INTO classes (id, teacher_last_name, normalized_teacher_last_name, default_academic_term, is_double_period, status,
       created_by, created_at, updated_at, course_name_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    row.id, row.teacher_last_name, row.normalized_teacher_last_name, row.default_academic_term, row.is_double_period, row.status,
    row.created_by, row.created_at, row.updated_at, row.course_name_id,
  )
  captureClassEvent(ctx, 'INSERT', null, row)
  queueClassMeetingSlotsValidation(ctx, row.id)
  return row
}

/**
 * Updates one section and returns the new row, or undefined when it does not
 * exist. Only keys present in `patch` are written.
 */
export function updateClass(ctx: Ctx, id: string, patch: ClassPatch): ClassRow | undefined {
  const old = getClass(ctx, id)
  if (!old) return undefined
  const draft: DraftClass = { ...old }
  if (patch.course_name_id !== undefined) draft.course_name_id = patch.course_name_id
  if ('teacher_last_name' in patch) draft.teacher_last_name = patch.teacher_last_name as string
  if (patch.normalized_teacher_last_name !== undefined) draft.normalized_teacher_last_name = patch.normalized_teacher_last_name
  if ('default_academic_term' in patch) draft.default_academic_term = patch.default_academic_term ?? null
  if (patch.is_double_period !== undefined) draft.is_double_period = patch.is_double_period ? 1 : 0
  if (patch.status !== undefined) draft.status = patch.status
  if ('created_by' in patch) draft.created_by = patch.created_by ?? null

  // BEFORE triggers, in name order.
  if ('course_name_id' in patch || 'default_academic_term' in patch) enforceClassTermRules(ctx, old, draft)
  if ('teacher_last_name' in patch) normalizeClassSectionFields(draft, patch.teacher_last_name ?? null)
  draft.updated_at = ctx.now
  if ('course_name_id' in patch || 'teacher_last_name' in patch || 'normalized_teacher_last_name' in patch) forceSpecialCourseTeacherNa(ctx, draft)
  assertClassConstraints(draft)
  const row: ClassRow = draft

  ctx.db.run(
    `UPDATE classes SET teacher_last_name = ?, normalized_teacher_last_name = ?, default_academic_term = ?, is_double_period = ?,
       status = ?, created_by = ?, updated_at = ?, course_name_id = ?
     WHERE id = ?`,
    row.teacher_last_name, row.normalized_teacher_last_name, row.default_academic_term, row.is_double_period,
    row.status, row.created_by, row.updated_at, row.course_name_id, id,
  )
  // AFTER triggers, in name order.
  captureClassEvent(ctx, 'UPDATE', old, row)
  if ('status' in patch) queueClassMeetingSlotsValidation(ctx, id)
  return row
}

/**
 * `UPDATE classes SET course_name_id = <to> WHERE course_name_id = <from>`,
 * row by row (as when two course names are merged). Returns the number of
 * sections moved.
 */
export function reassignClassesToCourseName(ctx: Ctx, fromCourseNameId: string, toCourseNameId: string): number {
  const ids = ctx.db.all<{ id: string }>('SELECT id FROM classes WHERE course_name_id = ? ORDER BY created_at, id', fromCourseNameId)
  for (const { id } of ids) updateClass(ctx, id, { course_name_id: toCourseNameId })
  return ids.length
}

/**
 * Deletes one section, reproducing the Postgres cascade: its default slots,
 * enrollments and enrollment slots are removed, and every active enrollment
 * logs a removal (with only `enrollment_id` in the metadata, because the
 * class row was already gone when the cascade fired), then `class_deleted`
 * is logged. Reports keep the row with `reported_class_id` set to NULL.
 * Returns whether a row was deleted.
 */
export function deleteClass(ctx: Ctx, id: string): boolean {
  const old = getClass(ctx, id)
  if (!old) return false
  const enrollments = ctx.db.all<EnrollmentRow>('SELECT * FROM class_enrollments WHERE class_id = ? ORDER BY created_at, id', id)
  ctx.db.run('DELETE FROM classes WHERE id = ?', id)
  for (const enrollment of enrollments) captureEnrollmentEvent(ctx, 'DELETE', enrollment, null)
  captureClassEvent(ctx, 'DELETE', old, null)
  return true
}

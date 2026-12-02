import type { Ctx } from '../core/context'
import { ApiError, raise, SqlState } from '../core/errors'
import { charLength, normalizeSearch } from '../core/normalize'
import { normalizeCourseDisplay } from '../domain/catalog/courses'
import { COURSE_ALIAS_SOURCES } from '../domain/schedule/types'

/**
 * Write helpers for `course_name_aliases` (alternative spellings that resolve
 * to a catalogue course). Implements the table's one trigger:
 *
 *  - `normalize_course_name_alias_fields` (BEFORE INSERT OR UPDATE OF alias, course_name_id)
 *    → `normalize_course_alias_fields`: display-normalizes the alias, derives
 *    `normalized_alias`, rejects an alias that equals a live course name, and
 *    sets `updated_at`.
 *
 * The table had no `set_updated_at` trigger: an update that does not set
 * `alias` or `course_name_id` keeps `updated_at` unless the patch sets it.
 * Deletes fired no triggers (`deleteCourseNameAlias` is a plain delete).
 */

export interface CourseNameAliasRow {
  id: string
  course_name_id: string
  alias: string
  normalized_alias: string
  source: string
  source_import_id: string | null
  created_by: string | null
  learned_count: number
  last_seen_at: string
  created_at: string
  updated_at: string
}

export interface CourseNameAliasInsert {
  id?: string
  course_name_id: string
  alias: string | null
  source?: string
  source_import_id?: string | null
  created_by?: string | null
  learned_count?: number
  last_seen_at?: string
}

/** The columns an UPDATE may set. A key that is present is in the SET list. */
export interface CourseNameAliasPatch {
  course_name_id?: string
  alias?: string | null
  source?: string
  source_import_id?: string | null
  created_by?: string | null
  learned_count?: number
  last_seen_at?: string
  updated_at?: string
}

export function getCourseNameAlias(ctx: Ctx, id: string): CourseNameAliasRow | undefined {
  return ctx.db.get<CourseNameAliasRow>('SELECT * FROM course_name_aliases WHERE id = ?', id)
}

export function getCourseNameAliasByNormalizedAlias(ctx: Ctx, normalizedAlias: string): CourseNameAliasRow | undefined {
  return ctx.db.get<CourseNameAliasRow>('SELECT * FROM course_name_aliases WHERE normalized_alias = ?', normalizedAlias)
}

/** `normalize_course_alias_fields`. */
function normalizeCourseAliasFields(ctx: Ctx, row: CourseNameAliasRow, alias: string | null): void {
  row.alias = normalizeCourseDisplay(alias)
  const length = charLength(row.alias)
  if (length < 2 || length > 160) raise(SqlState.check, 'invalid_course_alias')
  row.normalized_alias = normalizeSearch(row.alias)
  if (row.normalized_alias === '') raise(SqlState.check, 'invalid_course_alias')
  const conflictingCourseId = ctx.db.value<string>(
    `SELECT id FROM course_names WHERE normalized_name = ? AND status <> 'merged' LIMIT 1`,
    row.normalized_alias,
  )
  if (conflictingCourseId !== undefined && conflictingCourseId === row.course_name_id) raise(SqlState.unique, 'alias_matches_canonical_name')
  if (conflictingCourseId !== undefined) raise(SqlState.unique, 'alias_conflicts_with_course_name')
  row.updated_at = ctx.now
}

function assertAliasConstraints(ctx: Ctx, row: CourseNameAliasRow, previousNormalizedAlias: string | null): void {
  const length = charLength(row.alias)
  if (length < 2 || length > 160) raise(SqlState.check, 'new row violates check constraint', { details: 'course_name_aliases_alias_check' })
  if (!(row.learned_count > 0)) raise(SqlState.check, 'new row violates check constraint', { details: 'course_name_aliases_learned_count_check' })
  if (!(COURSE_ALIAS_SOURCES as readonly string[]).includes(row.source)) {
    raise(SqlState.check, 'new row violates check constraint', { details: 'course_name_aliases_source_check' })
  }
  if (row.normalized_alias !== previousNormalizedAlias && getCourseNameAliasByNormalizedAlias(ctx, row.normalized_alias)) {
    throw new ApiError(SqlState.unique, 'duplicate key value violates unique constraint "course_name_aliases_normalized_alias_key"', {
      details: 'course_name_aliases_normalized_alias_key',
    })
  }
}

/** Inserts an alias and returns the stored row. */
export function insertCourseNameAlias(ctx: Ctx, input: CourseNameAliasInsert): CourseNameAliasRow {
  const row: CourseNameAliasRow = {
    id: input.id ?? ctx.newId(),
    course_name_id: input.course_name_id,
    alias: '',
    normalized_alias: '',
    source: input.source ?? 'admin',
    source_import_id: input.source_import_id ?? null,
    created_by: input.created_by ?? null,
    learned_count: input.learned_count ?? 1,
    last_seen_at: input.last_seen_at ?? ctx.now,
    created_at: ctx.now,
    updated_at: ctx.now,
  }
  normalizeCourseAliasFields(ctx, row, input.alias)
  assertAliasConstraints(ctx, row, null)
  ctx.db.run(
    `INSERT INTO course_name_aliases (id, course_name_id, alias, normalized_alias, source, source_import_id, created_by,
       learned_count, last_seen_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    row.id, row.course_name_id, row.alias, row.normalized_alias, row.source, row.source_import_id, row.created_by,
    row.learned_count, row.last_seen_at, row.created_at, row.updated_at,
  )
  return row
}

/**
 * Updates one alias and returns the new row, or undefined when it does not
 * exist. Setting `alias` or `course_name_id` re-runs the normalization
 * trigger (which also sets `updated_at`).
 */
export function updateCourseNameAlias(ctx: Ctx, id: string, patch: CourseNameAliasPatch): CourseNameAliasRow | undefined {
  const old = getCourseNameAlias(ctx, id)
  if (!old) return undefined
  const next: CourseNameAliasRow = { ...old }
  if (patch.course_name_id !== undefined) next.course_name_id = patch.course_name_id
  if (patch.source !== undefined) next.source = patch.source
  if (patch.source_import_id !== undefined) next.source_import_id = patch.source_import_id
  if (patch.created_by !== undefined) next.created_by = patch.created_by
  if (patch.learned_count !== undefined) next.learned_count = patch.learned_count
  if (patch.last_seen_at !== undefined) next.last_seen_at = patch.last_seen_at
  if (patch.updated_at !== undefined) next.updated_at = patch.updated_at
  if ('alias' in patch || 'course_name_id' in patch) {
    normalizeCourseAliasFields(ctx, next, 'alias' in patch ? patch.alias ?? null : old.alias)
  }
  assertAliasConstraints(ctx, next, old.normalized_alias)
  ctx.db.run(
    `UPDATE course_name_aliases SET course_name_id = ?, alias = ?, normalized_alias = ?, source = ?, source_import_id = ?,
       created_by = ?, learned_count = ?, last_seen_at = ?, updated_at = ?
     WHERE id = ?`,
    next.course_name_id, next.alias, next.normalized_alias, next.source, next.source_import_id,
    next.created_by, next.learned_count, next.last_seen_at, next.updated_at, id,
  )
  return next
}

/**
 * `UPDATE course_name_aliases SET course_name_id = <to>, updated_at = now()
 * WHERE course_name_id = <from>`: moves every alias of one course to another
 * (as when two course names are merged), one row at a time through the
 * trigger. Returns the number of aliases moved.
 */
export function reassignCourseNameAliases(ctx: Ctx, fromCourseNameId: string, toCourseNameId: string): number {
  const ids = ctx.db.all<{ id: string }>('SELECT id FROM course_name_aliases WHERE course_name_id = ? ORDER BY created_at, id', fromCourseNameId)
  for (const { id } of ids) updateCourseNameAlias(ctx, id, { course_name_id: toCourseNameId, updated_at: ctx.now })
  return ids.length
}

/** Deletes one alias (no triggers fired on delete). Returns whether a row was deleted. */
export function deleteCourseNameAlias(ctx: Ctx, id: string): boolean {
  return ctx.db.run('DELETE FROM course_name_aliases WHERE id = ?', id).changes > 0
}

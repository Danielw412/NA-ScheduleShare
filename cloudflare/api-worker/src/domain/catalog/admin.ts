import type { Ctx } from '../../core/context'
import { raise, SqlState } from '../../core/errors'
import { writeAudit } from '../../core/eventLog'
import { requireAdmin } from '../../core/guards'
import { charLength, normalizeSearch, trimSpaces } from '../../core/normalize'
import { reassignClassesToCourseName } from '../../tables/classes'
import {
  deleteCourseNameAlias, getCourseNameAlias, reassignCourseNameAliases, type CourseNameAliasRow,
} from '../../tables/courseNameAliases'
import { getCourseName, insertCourseName, updateCourseName } from '../../tables/courseNames'
import type { CourseNameStatus } from '../schedule/types'
import { upsertCourseNameAlias } from './aliases'
import { normalizeCourseDisplay } from './courses'
import { courseNameAliasJson, courseNameJson } from './snapshots'

/**
 * The administrator catalogue tools: listing, creating, renaming, enabling
 * and merging course names, and managing their aliases. Every change is
 * audited with the reason the administrator gave.
 */

/** `char_length(trim(coalesce(action_reason, ''))) < 3`. */
function reasonTooShort(reason: string | null): boolean {
  return charLength(trimSpaces(reason ?? '')) < 3
}

// ------------------------------------------------------------ listing

export interface AdminCourseNameAlias {
  id: string
  alias: string
  source: string
  source_import_id: string | null
  learned_count: number
  last_seen_at: string
  created_at: string
}

export interface AdminCourseName {
  course_name_id: string
  course_name: string
  status: CourseNameStatus
  source: string
  section_count: number
  active_section_count: number
  alias_count: number
  aliases: AdminCourseNameAlias[]
  created_at: string
  updated_at: string
}

/**
 * The aliases of every course, grouped by course. `jsonb_agg(distinct ...)`
 * ordered the objects by jsonb comparison, which for objects with the same
 * keys compares the shortest key first: `id`.
 */
function aliasesByCourse(ctx: Ctx): Map<string, AdminCourseNameAlias[]> {
  const grouped = new Map<string, AdminCourseNameAlias[]>()
  for (const row of ctx.db.all<CourseNameAliasRow>('SELECT * FROM course_name_aliases ORDER BY course_name_id, id')) {
    const alias: AdminCourseNameAlias = {
      id: row.id,
      alias: row.alias,
      source: row.source,
      source_import_id: row.source_import_id,
      learned_count: row.learned_count,
      last_seen_at: row.last_seen_at,
      created_at: row.created_at,
    }
    const list = grouped.get(row.course_name_id)
    if (list) list.push(alias)
    else grouped.set(row.course_name_id, [alias])
  }
  return grouped
}

/** `private.admin_list_course_names()`: every course name (including disabled and merged ones) with its usage and aliases, by name. */
export function adminListCourseNames(ctx: Ctx): AdminCourseName[] {
  requireAdmin(ctx)
  const aliases = aliasesByCourse(ctx)
  return ctx.db.all<Omit<AdminCourseName, 'aliases'>>(
    `SELECT course.id AS course_name_id, course.name AS course_name, course.status, course.source,
            (SELECT count(*) FROM classes class_record WHERE class_record.course_name_id = course.id) AS section_count,
            (SELECT count(*) FROM classes class_record WHERE class_record.course_name_id = course.id AND class_record.status = 'active') AS active_section_count,
            (SELECT count(*) FROM course_name_aliases alias_record WHERE alias_record.course_name_id = course.id) AS alias_count,
            course.created_at, course.updated_at
     FROM course_names course
     ORDER BY course.name`,
  ).map((row) => ({
    course_name_id: row.course_name_id,
    course_name: row.course_name,
    status: row.status,
    source: row.source,
    section_count: row.section_count,
    active_section_count: row.active_section_count,
    alias_count: row.alias_count,
    aliases: aliases.get(row.course_name_id) ?? [],
    created_at: row.created_at,
    updated_at: row.updated_at,
  }))
}

// ------------------------------------------------------------ course names

/** `private.admin_create_course_name(input_name, action_reason)`: adds an approved course name and returns its id. */
export function adminCreateCourseName(ctx: Ctx, inputName: string | null, reason: string | null): string {
  const displayName = normalizeCourseDisplay(inputName)
  const actorId = requireAdmin(ctx)
  const length = charLength(displayName)
  if (length < 2 || length > 120) raise(SqlState.check, 'invalid_course_name')
  if (reasonTooShort(reason)) raise(SqlState.check, 'course_name_reason_required')
  const { row } = insertCourseName(ctx, { name: displayName, normalized_name: normalizeSearch(displayName), source: 'admin', created_by: actorId })
  writeAudit(ctx, {
    actorId, action: 'course_name_created', targetType: 'course_name', targetId: row.id,
    before: null, after: { name: displayName }, reason,
  })
  return row.id
}

/**
 * `private.admin_rename_course_name(course_name_id, next_name, action_reason)`:
 * renames a course and keeps the previous name as a `system` alias. A course
 * may be renamed back to one of its own aliases (that alias is dropped).
 */
export function adminRenameCourseName(ctx: Ctx, courseNameId: string | null, nextName: string | null, reason: string | null): void {
  const actorId = requireAdmin(ctx)
  const nextNormalized = normalizeSearch(nextName)
  if (reasonTooShort(reason)) raise(SqlState.check, 'course_name_reason_required')
  const before = courseNameId === null ? undefined : getCourseName(ctx, courseNameId)
  if (!before) raise(SqlState.notFound, 'course_name_not_found')

  const ownAlias = ctx.db.value<string>(
    'SELECT id FROM course_name_aliases WHERE course_name_id = ? AND normalized_alias = ?',
    before.id, nextNormalized,
  )
  if (ownAlias !== undefined) deleteCourseNameAlias(ctx, ownAlias)

  updateCourseName(ctx, before.id, { name: nextName })
  upsertCourseNameAlias(ctx, before.id, before.name, 'system', null, actorId, false)

  writeAudit(ctx, {
    actorId, action: 'course_name_renamed', targetType: 'course_name', targetId: before.id,
    before: courseNameJson(before), after: courseNameJson(getCourseName(ctx, before.id)), reason,
  })
}

/**
 * `private.admin_set_course_name_enabled(course_name_id, next_enabled, action_reason)`:
 * enables or disables a course for new schedules (NULL disables). A merged
 * course cannot be changed.
 */
export function adminSetCourseNameEnabled(ctx: Ctx, courseNameId: string | null, nextEnabled: boolean | null, reason: string | null): void {
  const actorId = requireAdmin(ctx)
  const before = courseNameId === null ? undefined : getCourseName(ctx, courseNameId)
  if (!before) raise(SqlState.notFound, 'course_name_not_found')
  if (before.status === 'merged') raise(SqlState.check, 'merged_course_name_cannot_be_enabled')
  if (reasonTooShort(reason)) raise(SqlState.check, 'course_name_reason_required')
  const after = updateCourseName(ctx, before.id, { status: nextEnabled === true ? 'active' : 'disabled' })
  writeAudit(ctx, {
    actorId, action: nextEnabled === true ? 'course_name_enabled' : 'course_name_disabled', targetType: 'course_name',
    targetId: before.id, before: courseNameJson(before), after: courseNameJson(after), reason,
  })
}

/**
 * `private.admin_merge_course_names(canonical_course_name_id, duplicate_course_name_id, action_reason)`:
 * moves the duplicate's aliases and sections to the active canonical course,
 * marks the duplicate merged, and keeps its name as a `system` alias of the
 * canonical course.
 */
export function adminMergeCourseNames(ctx: Ctx, canonicalId: string | null, duplicateId: string | null, reason: string | null): void {
  const actorId = requireAdmin(ctx)
  if (canonicalId !== null && canonicalId === duplicateId) raise(SqlState.check, 'merge_requires_two_course_names')
  const canonical = canonicalId === null ? undefined : getCourseName(ctx, canonicalId)
  const duplicate = duplicateId === null ? undefined : getCourseName(ctx, duplicateId)
  if (!canonical || !duplicate) raise(SqlState.notFound, 'course_name_not_found')
  if (canonical.status !== 'active' || duplicate.status === 'merged') raise(SqlState.check, 'invalid_course_name_merge_status')
  if (reasonTooShort(reason)) raise(SqlState.check, 'course_name_reason_required')

  const before = {
    canonical: courseNameJson(canonical),
    duplicate: courseNameJson(duplicate),
    section_count: ctx.db.value<number>('SELECT count(*) FROM classes WHERE course_name_id = ?', duplicate.id) ?? 0,
    alias_count: ctx.db.value<number>('SELECT count(*) FROM course_name_aliases WHERE course_name_id = ?', duplicate.id) ?? 0,
  }

  const sameAsCanonical = ctx.db.value<string>(
    'SELECT id FROM course_name_aliases WHERE course_name_id = ? AND normalized_alias = ?',
    duplicate.id, canonical.normalized_name,
  )
  if (sameAsCanonical !== undefined) deleteCourseNameAlias(ctx, sameAsCanonical)
  reassignCourseNameAliases(ctx, duplicate.id, canonical.id)
  reassignClassesToCourseName(ctx, duplicate.id, canonical.id)
  updateCourseName(ctx, duplicate.id, { status: 'merged' })
  upsertCourseNameAlias(ctx, canonical.id, duplicate.name, 'system', null, actorId, false)

  writeAudit(ctx, {
    actorId, action: 'course_names_merged', targetType: 'course_name', targetId: canonical.id,
    before, after: { canonical_course_name_id: canonical.id, duplicate_course_name_id: duplicate.id }, reason,
  })
}

// ------------------------------------------------------------ aliases

/** `private.admin_add_course_name_alias(course_name_id, input_alias, action_reason)`: adds an alias by hand and returns its id. */
export function adminAddCourseNameAlias(ctx: Ctx, courseNameId: string | null, inputAlias: string | null, reason: string | null): string {
  const actorId = requireAdmin(ctx)
  const normalizedInput = normalizeSearch(inputAlias)
  if (reasonTooShort(reason)) raise(SqlState.check, 'course_alias_reason_required')
  const course = courseNameId === null ? undefined : getCourseName(ctx, courseNameId)
  if (!course || course.status === 'merged') raise(SqlState.notFound, 'course_name_not_found')
  if (ctx.db.get(`SELECT 1 FROM course_names WHERE normalized_name = ? AND status <> 'merged'`, normalizedInput) !== undefined) {
    raise(SqlState.unique, 'alias_conflicts_with_course_name')
  }
  if (ctx.db.get('SELECT 1 FROM course_name_aliases WHERE normalized_alias = ?', normalizedInput) !== undefined) {
    raise(SqlState.unique, 'course_alias_already_exists')
  }
  const aliasId = upsertCourseNameAlias(ctx, course.id, inputAlias, 'admin', null, actorId, false)
  if (aliasId === null) raise(SqlState.check, 'invalid_course_alias')
  writeAudit(ctx, {
    actorId, action: 'course_alias_created', targetType: 'course_name', targetId: course.id,
    before: null, after: { alias_id: aliasId, alias: normalizeCourseDisplay(inputAlias) }, reason,
  })
  return aliasId
}

/** `private.admin_delete_course_name_alias(alias_id, action_reason)`: removes an alias. */
export function adminDeleteCourseNameAlias(ctx: Ctx, aliasId: string | null, reason: string | null): void {
  const actorId = requireAdmin(ctx)
  if (reasonTooShort(reason)) raise(SqlState.check, 'course_alias_reason_required')
  const alias = aliasId === null ? undefined : getCourseNameAlias(ctx, aliasId)
  if (!alias) raise(SqlState.notFound, 'course_alias_not_found')
  deleteCourseNameAlias(ctx, alias.id)
  writeAudit(ctx, {
    actorId, action: 'course_alias_deleted', targetType: 'course_name', targetId: alias.course_name_id,
    before: courseNameAliasJson(alias), after: null, reason,
  })
}

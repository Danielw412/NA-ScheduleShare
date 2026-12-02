import type { Ctx } from '../../core/context'
import { raise, SqlState } from '../../core/errors'
import { writeEventLog } from '../../core/eventLog'
import { charLength, normalizeSearch } from '../../core/normalize'
import { getCourseNameAliasByNormalizedAlias, insertCourseNameAlias, updateCourseNameAlias } from '../../tables/courseNameAliases'
import { getCourseName } from '../../tables/courseNames'
import { COURSE_ALIAS_SOURCES } from '../schedule/types'
import { normalizeCourseDisplay } from './courses'

/**
 * `private.upsert_course_name_alias(course_name_id, alias, source, import_id, actor_id, write_learning_event)`:
 * records another spelling of a catalogue course, or refreshes it when the
 * course already has it. Returns the alias id, or null when the alias cannot
 * be stored: blank or too long, the course is missing or merged, the alias is
 * the course's own name or another live course's name, or it already belongs
 * to a different course. An `import_correction` refresh counts one more
 * learning. Internal: no API role could execute it.
 */
export function upsertCourseNameAlias(
  ctx: Ctx,
  targetCourseNameId: string | null,
  inputAlias: string | null,
  aliasSource: string,
  importId: string | null = null,
  actorId: string | null = null,
  writeLearningEvent = false,
): string | null {
  const displayAlias = normalizeCourseDisplay(inputAlias)
  const normalizedInput = normalizeSearch(inputAlias)
  const effectiveActorId = actorId !== null && ctx.db.get('SELECT 1 FROM profiles WHERE id = ?', actorId) !== undefined ? actorId : null

  if (!(COURSE_ALIAS_SOURCES as readonly string[]).includes(aliasSource)) raise(SqlState.check, 'invalid_course_alias_source')
  const length = charLength(displayAlias)
  if (length < 2 || length > 160 || normalizedInput === '') return null

  const course = targetCourseNameId === null ? undefined : getCourseName(ctx, targetCourseNameId)
  if (!course || course.status === 'merged' || normalizedInput === course.normalized_name) return null
  if (ctx.db.get(`SELECT 1 FROM course_names WHERE normalized_name = ? AND status <> 'merged'`, normalizedInput) !== undefined) return null

  const existing = getCourseNameAliasByNormalizedAlias(ctx, normalizedInput)
  if (existing) {
    if (existing.course_name_id !== course.id) return null
    updateCourseNameAlias(ctx, existing.id, {
      learned_count: existing.learned_count + (aliasSource === 'import_correction' ? 1 : 0),
      last_seen_at: ctx.now,
      source_import_id: importId ?? existing.source_import_id,
      updated_at: ctx.now,
    })
    return existing.id
  }

  const created = insertCourseNameAlias(ctx, {
    course_name_id: course.id,
    alias: displayAlias,
    source: aliasSource,
    source_import_id: importId,
    created_by: effectiveActorId,
  })
  if (writeLearningEvent) {
    writeEventLog(ctx, {
      category: 'import', name: 'course_alias_learned', actorId: effectiveActorId, subjectId: effectiveActorId,
      targetType: 'course_name', targetId: course.id, result: 'succeeded',
      metadata: { alias_id: created.id, alias: displayAlias, import_id: importId, source: aliasSource },
    })
  }
  return created.id
}

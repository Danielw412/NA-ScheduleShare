import type { Ctx } from '../../core/context'
import type { AcademicTerm, CourseTermPolicy, MeetingSlot } from '../schedule/types'

/**
 * The catalogue and sections the importer matches a screenshot against.
 * These two functions exist only in the port: the old Edge Function read the
 * tables directly (`supabase/functions/schedule-import/index.ts`). The Worker
 * calls them only after `schedule_import_prepare` (or the guest variant)
 * admitted the caller, so they check nothing themselves.
 */

export interface ImportCatalogCourse {
  id: string
  name: string
  term_policy: CourseTermPolicy
  aliases: string[]
}

/**
 * Replaces `loadCatalog`: `course_names` with `status = 'active'` ordered by
 * name, each with its aliases (trimmed, blanks dropped). The original
 * embedded the aliases without an order; they are listed oldest first.
 */
export function scheduleImportCatalog(ctx: Ctx): ImportCatalogCourse[] {
  const courses = ctx.db.all<{ id: string; name: string; term_policy: CourseTermPolicy }>(
    `SELECT id, name, term_policy FROM course_names WHERE status = 'active' ORDER BY name`,
  )
  const aliases = new Map<string, string[]>()
  const rows = ctx.db.all<{ course_name_id: string; alias: string }>(
    `SELECT alias.course_name_id, alias.alias FROM course_name_aliases alias
     JOIN course_names course ON course.id = alias.course_name_id
     WHERE course.status = 'active'
     ORDER BY alias.created_at, alias.id`,
  )
  for (const row of rows) {
    // `value.alias.trim()` in the Edge Function: JavaScript trim, not Postgres trim.
    const alias = row.alias.trim()
    if (alias === '') continue
    const list = aliases.get(row.course_name_id)
    if (list) list.push(alias)
    else aliases.set(row.course_name_id, [alias])
  }
  return courses.map((course) => ({ ...course, aliases: aliases.get(course.id) ?? [] }))
}

export interface ImportExistingClass {
  id: string
  course_name_id: string
  teacher_last_name: string
  default_academic_term: AcademicTerm
  meeting_slots: MeetingSlot[]
}

/**
 * Replaces `loadClasses`: active `classes` of the given courses ordered by
 * id, each with its default meeting slots (by day, then period; the original
 * embedded them without an order). The id list is passed as one JSON
 * parameter, so it is not limited by the 100-parameter cap.
 */
export function scheduleImportClasses(ctx: Ctx, courseNameIds: (string | null)[] | null): ImportExistingClass[] {
  const ids = [...new Set((courseNameIds ?? []).filter((id): id is string => id !== null))]
  if (ids.length === 0) return []
  const classes = ctx.db.all<Omit<ImportExistingClass, 'meeting_slots'>>(
    `SELECT id, course_name_id, teacher_last_name, default_academic_term FROM classes
     WHERE status = 'active' AND course_name_id IN (SELECT value FROM json_each(?))
     ORDER BY id`,
    JSON.stringify(ids),
  )
  if (classes.length === 0) return []
  const slots = new Map<string, MeetingSlot[]>()
  const slotRows = ctx.db.all<MeetingSlot & { class_id: string }>(
    `SELECT class_id, day_type, period_number FROM class_meeting_slots
     WHERE class_id IN (SELECT value FROM json_each(?))
     ORDER BY class_id, day_type, period_number`,
    JSON.stringify(classes.map((row) => row.id)),
  )
  for (const row of slotRows) {
    const slot: MeetingSlot = { day_type: row.day_type, period_number: row.period_number }
    const list = slots.get(row.class_id)
    if (list) list.push(slot)
    else slots.set(row.class_id, [slot])
  }
  return classes.map((row) => ({ ...row, meeting_slots: slots.get(row.id) ?? [] }))
}

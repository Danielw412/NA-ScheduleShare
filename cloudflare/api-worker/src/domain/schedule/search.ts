import type { Ctx } from '../../core/context'
import { requireActiveUser } from '../../core/guards'
import { normalizeSearch } from '../../core/normalize'
import { bool } from '../../core/values'
import { compareCodePoints, likeContains, realOutput, similarEnough, similarity } from './trigram'
import type { AcademicTerm, CourseTermPolicy, DayType, MeetingSlot } from './types'

/**
 * Section search for the Add Class dialog. The original ranked with pg_trgm
 * in SQL; here the active sections are read once and filtered and scored in
 * TypeScript with the same rules (see `trigram.ts`).
 */

export interface ClassSearchResult {
  class_id: string
  course_name_id: string
  course_name: string
  course_term_policy: CourseTermPolicy
  teacher_last_name: string
  default_academic_term: AcademicTerm
  is_double_period: boolean
  meeting_slots: MeetingSlot[]
  score: number
}

export interface ClassSearchFilters {
  query: string | null
  dayType: DayType | null
  periodNumber: number | null
  limit: number | null
  term: AcademicTerm | null
}

interface SectionRow {
  class_id: string
  course_name_id: string
  course_name: string
  normalized_name: string
  course_term_policy: CourseTermPolicy
  teacher_last_name: string
  normalized_teacher_last_name: string
  default_academic_term: AcademicTerm
  is_double_period: number
}

/** `left(value, 100)`: the first 100 characters. */
function firstCharacters(value: string, count: number): string {
  return [...value].slice(0, count).join('')
}

function activeSections(ctx: Ctx): { sections: SectionRow[]; slots: Map<string, MeetingSlot[]> } {
  const sections = ctx.db.all<SectionRow>(
    `SELECT class_record.id AS class_id, course_name.id AS course_name_id, course_name.name AS course_name,
            course_name.normalized_name, course_name.term_policy AS course_term_policy, class_record.teacher_last_name,
            class_record.normalized_teacher_last_name, class_record.default_academic_term, class_record.is_double_period
     FROM classes class_record JOIN course_names course_name ON course_name.id = class_record.course_name_id
     WHERE class_record.status = 'active' AND course_name.status = 'active'`,
  )
  const slots = new Map<string, MeetingSlot[]>()
  for (const slot of ctx.db.all<MeetingSlot & { class_id: string }>(
    `SELECT slot.class_id, slot.day_type, slot.period_number
     FROM class_meeting_slots slot
     JOIN classes class_record ON class_record.id = slot.class_id
     JOIN course_names course_name ON course_name.id = class_record.course_name_id
     WHERE class_record.status = 'active' AND course_name.status = 'active'
     ORDER BY slot.class_id, slot.day_type, slot.period_number`,
  )) {
    const list = slots.get(slot.class_id)
    const entry = { day_type: slot.day_type, period_number: slot.period_number }
    if (list) list.push(entry)
    else slots.set(slot.class_id, [entry])
  }
  return { sections, slots }
}

function matchesQuery(section: SectionRow, query: string): boolean {
  return query === ''
    || likeContains(section.normalized_name, query)
    || likeContains(section.normalized_teacher_last_name, query)
    || similarEnough(section.normalized_name, query)
    || similarEnough(section.normalized_teacher_last_name, query)
}

function matchesTerm(section: SectionRow, term: AcademicTerm | null): boolean {
  return term === null
    || section.default_academic_term === 'full_year'
    || section.default_academic_term === term
    || section.course_term_policy === 'flexible_attendance'
    || section.course_term_policy === 'lunch'
}

function matchesSlotFilter(section: SectionRow, slots: MeetingSlot[], dayType: DayType | null, period: number | null): boolean {
  // Gym and Study Hall students choose their own day, so only the period has to match.
  if (section.course_term_policy === 'flexible_attendance' && (period === null || slots.some((slot) => slot.period_number === period))) return true
  if (dayType === null && period === null) return true
  return slots.some((slot) => (dayType === null || slot.day_type === dayType) && (period === null || slot.period_number === period))
}

/**
 * The relevance score. Postgres resolved `real * integer` as `real * double
 * precision`, so the sum was computed in double precision and rounded to
 * `real` once, by the final cast.
 */
function score(section: SectionRow, slots: MeetingSlot[], query: string, dayType: DayType | null, period: number | null): number {
  const exactCell = dayType !== null && period !== null && slots.some((slot) => slot.day_type === dayType && slot.period_number === period)
  const textScore = query === ''
    ? 10
    : Math.max(similarity(section.normalized_name, query), similarity(section.normalized_teacher_last_name, query)) * 40
  const exactName = section.normalized_name === query ? 30 : 0
  return Math.fround((exactCell ? 50 : 0) + textScore + exactName)
}

/**
 * The shared body of `private.search_classes` and `public.guest_search_classes`:
 * active sections of active courses that have default slots, matching the
 * text query (substring or trigram similarity on course or teacher), the term
 * and the day/period cell, best score first, then course name and teacher.
 */
function findClasses(ctx: Ctx, filters: ClassSearchFilters, defaultLimit: number): ClassSearchResult[] {
  const query = normalizeSearch(firstCharacters(filters.query ?? '', 100))
  const { dayType, periodNumber: period, term } = filters
  const { sections, slots } = activeSections(ctx)
  const results: ClassSearchResult[] = []
  for (const section of sections) {
    const sectionSlots = slots.get(section.class_id)
    if (!sectionSlots) continue
    if (!matchesQuery(section, query) || !matchesTerm(section, term) || !matchesSlotFilter(section, sectionSlots, dayType, period)) continue
    results.push({
      class_id: section.class_id,
      course_name_id: section.course_name_id,
      course_name: section.course_name,
      course_term_policy: section.course_term_policy,
      teacher_last_name: section.teacher_last_name,
      default_academic_term: section.default_academic_term,
      is_double_period: bool(section.is_double_period) === true,
      meeting_slots: sectionSlots,
      score: score(section, sectionSlots, query, dayType, period),
    })
  }
  results.sort((left, right) => right.score - left.score
    || compareCodePoints(left.course_name, right.course_name)
    || compareCodePoints(left.teacher_last_name, right.teacher_last_name))
  const limit = Math.min(Math.max(filters.limit ?? defaultLimit, 1), 1000)
  return results.slice(0, limit).map((result) => ({ ...result, score: realOutput(result.score) }))
}

/** `private.search_classes(query, day_type, period_number, limit, term)`: section search for signed-in students (20 results by default). */
export function searchClasses(ctx: Ctx, filters: ClassSearchFilters): ClassSearchResult[] {
  requireActiveUser(ctx)
  return findClasses(ctx, filters, 20)
}

/** `public.guest_search_classes(...)`: the same search for signed-out visitors, up to the whole catalogue (1000) by default. */
export function guestSearchClasses(ctx: Ctx, filters: ClassSearchFilters): ClassSearchResult[] {
  return findClasses(ctx, filters, 1000)
}

import type { Ctx } from '../../core/context'
import { raise, SqlState } from '../../core/errors'
import { pgLower, trimSpaces } from '../../core/normalize'
import { bool } from '../../core/values'
import { classSlotsJson, enrollmentSlotsJson } from '../schedule/slots'
import type { MeetingSlot } from '../schedule/types'
import type { ScheduleEngineJobRow } from '../../tables/scheduleEngineJobs'
import { compareTextNullsLast, isJsonObject, jsonbField, jsonbFieldText, jsonbOutput, type JsonObject } from './jsonb'

/**
 * `public.get_schedule_engine_worker_input(p_job_id, p_worker_id)`: everything
 * the laptop worker needs for one claimed job, including the student's email
 * address for the completion notice. Built by
 * `private.get_schedule_engine_worker_input_unexpanded` and then
 * `private.expand_schedule_engine_flexible_sections`.
 */
export function getScheduleEngineWorkerInput(ctx: Ctx, jobId: string | null, workerId: string | null): JsonObject {
  return expandScheduleEngineFlexibleSections(getScheduleEngineWorkerInputUnexpanded(ctx, jobId, workerId))
}

/** `nullif(trim(value), '')`. */
function trimmedOrNull(value: string | null): string | null {
  if (value === null) return null
  const trimmed = trimSpaces(value)
  return trimmed === '' ? null : trimmed
}

interface EnrollmentContext {
  enrollment_id: string
  class_id: string
  course_id: string
  course_name: string
  course_term_policy: string
  teacher_last_name: string
  academic_term: string
  is_double_period: number
}

function courseContext(ctx: Ctx, row: EnrollmentContext): JsonObject {
  return {
    enrollment_id: row.enrollment_id,
    class_id: row.class_id,
    course_id: row.course_id,
    course_name: row.course_name,
    course_term_policy: row.course_term_policy,
    teacher_last_name: row.teacher_last_name,
    academic_term: row.academic_term,
    is_double_period: bool(row.is_double_period),
    meeting_slots: enrollmentSlotsJson(ctx, row.enrollment_id),
  }
}

/** Raises unless every snapshotted source enrollment and target course is still usable. */
function assertRequestUnchanged(ctx: Ctx, job: ScheduleEngineJobRow): void {
  const sources = ctx.db.value<number>('SELECT count(*) FROM schedule_engine_replacements WHERE job_id = ?', job.id) ?? 0
  const usableSources = ctx.db.value<number>(
    `SELECT count(*) FROM schedule_engine_replacements source
     JOIN class_enrollments enrollment ON enrollment.id = source.enrollment_id AND enrollment.student_id = ? AND enrollment.active = 1
     JOIN classes class_record ON class_record.id = enrollment.class_id AND class_record.status = 'active'
     WHERE source.job_id = ?`,
    job.user_id, job.id,
  ) ?? 0
  const targets = ctx.db.value<number>('SELECT count(*) FROM schedule_engine_replacement_courses WHERE job_id = ?', job.id) ?? 0
  const usableTargets = ctx.db.value<number>(
    `SELECT count(*) FROM schedule_engine_replacement_courses target
     JOIN course_names course_name ON course_name.id = target.course_name_id AND course_name.status = 'active'
     WHERE target.job_id = ?`,
    job.id,
  ) ?? 0
  if (usableSources !== sources || usableTargets !== targets) raise(SqlState.prerequisite, 'schedule_engine_request_data_changed')
}

function currentSchedule(ctx: Ctx, userId: string): JsonObject[] {
  return ctx.db.all<EnrollmentContext>(
    `SELECT enrollment.id AS enrollment_id, class_record.id AS class_id, course_name.id AS course_id, course_name.name AS course_name,
       course_name.term_policy AS course_term_policy, class_record.teacher_last_name, enrollment.academic_term, class_record.is_double_period
     FROM class_enrollments enrollment
     JOIN classes class_record ON class_record.id = enrollment.class_id AND class_record.status = 'active'
     JOIN course_names course_name ON course_name.id = class_record.course_name_id
     WHERE enrollment.student_id = ? AND enrollment.active = 1
     ORDER BY enrollment.created_at, enrollment.id`,
    userId,
  ).map((row) => courseContext(ctx, row))
}

function sourceCourses(ctx: Ctx, jobId: string): JsonObject[] {
  return ctx.db.all<EnrollmentContext & { position: number }>(
    `SELECT source."position" AS position, source_enrollment.id AS enrollment_id, source_class.id AS class_id, source_course.id AS course_id,
       source_course.name AS course_name, source_course.term_policy AS course_term_policy, source_class.teacher_last_name,
       source_enrollment.academic_term, source_class.is_double_period
     FROM schedule_engine_replacements source
     JOIN class_enrollments source_enrollment ON source_enrollment.id = source.enrollment_id
     JOIN classes source_class ON source_class.id = source_enrollment.class_id
     JOIN course_names source_course ON source_course.id = source_class.course_name_id
     WHERE source.job_id = ?
     ORDER BY source."position"`,
    jobId,
  ).map((row) => ({ position: row.position, enrollment_id: row.enrollment_id, current_course: courseContext(ctx, row) }))
}

function replacementCourses(ctx: Ctx, jobId: string): JsonObject[] {
  return ctx.db.all<{ position: number; course_id: string; course_name: string; course_term_policy: string }>(
    `SELECT target."position" AS position, course_name.id AS course_id, course_name.name AS course_name, course_name.term_policy AS course_term_policy
     FROM schedule_engine_replacement_courses target
     JOIN course_names course_name ON course_name.id = target.course_name_id
     WHERE target.job_id = ?
     ORDER BY target."position"`,
    jobId,
  )
}

interface Placement {
  course_id: string
  course_name: string
  course_term_policy: string
  class_id: string
  teacher_last_name: string
  default_academic_term: string
  academic_term: string
  is_double_period: boolean | null
  meeting_slots: MeetingSlot[]
  active_enrollment_count: number
  pattern_source: 'section_default' | 'existing_enrollment'
}

interface SectionRow {
  course_id: string
  course_name: string
  course_term_policy: string
  class_id: string
  teacher_last_name: string
  default_academic_term: string
  is_double_period: number
}

/**
 * The `available_sections` of the unexpanded input: every active section of
 * the replacement courses and of the courses the student keeps, with its
 * default pattern, plus each distinct pattern students actually attend in a
 * flexible-attendance section.
 */
function availableSections(ctx: Ctx, job: ScheduleEngineJobRow): Placement[] {
  // relevant_course_ids: the targets, plus the courses of the active enrollments that are not being replaced.
  const sections = ctx.db.all<SectionRow>(
    `WITH relevant_course_ids AS (
       SELECT course_name_id FROM schedule_engine_replacement_courses WHERE job_id = ?
       UNION
       SELECT class_record.course_name_id FROM class_enrollments enrollment
       JOIN classes class_record ON class_record.id = enrollment.class_id
       WHERE enrollment.student_id = ? AND enrollment.active = 1
         AND NOT EXISTS (SELECT 1 FROM schedule_engine_replacements source WHERE source.job_id = ? AND source.enrollment_id = enrollment.id)
     )
     SELECT course_name.id AS course_id, course_name.name AS course_name, course_name.term_policy AS course_term_policy,
       class_record.id AS class_id, class_record.teacher_last_name, class_record.default_academic_term, class_record.is_double_period
     FROM relevant_course_ids relevant
     JOIN course_names course_name ON course_name.id = relevant.course_name_id AND course_name.status = 'active'
     JOIN classes class_record ON class_record.course_name_id = course_name.id AND class_record.status = 'active'`,
    job.id, job.user_id, job.id,
  )
  const placements: Placement[] = []
  for (const section of sections) {
    const base = {
      course_id: section.course_id, course_name: section.course_name, course_term_policy: section.course_term_policy,
      class_id: section.class_id, teacher_last_name: section.teacher_last_name, default_academic_term: section.default_academic_term,
      is_double_period: bool(section.is_double_period),
    }
    const enrollments = ctx.db.all<{ id: string; academic_term: string }>(
      'SELECT id, academic_term FROM class_enrollments WHERE class_id = ? AND active = 1',
      section.class_id,
    )
    // section_defaults
    placements.push({
      ...base, academic_term: section.default_academic_term, meeting_slots: classSlotsJson(ctx, section.class_id),
      active_enrollment_count: enrollments.length, pattern_source: 'section_default',
    })
    // observed_flexible_patterns: grouped by term and the enrollment's own slots.
    if (section.course_term_policy !== 'flexible_attendance') continue
    const observed = new Map<string, Placement>()
    for (const enrollment of enrollments) {
      const meetingSlots = enrollmentSlotsJson(ctx, enrollment.id)
      const key = `${enrollment.academic_term}|${jsonbOutput(meetingSlots)}`
      const existing = observed.get(key)
      if (existing) existing.active_enrollment_count += 1
      else observed.set(key, { ...base, academic_term: enrollment.academic_term, meeting_slots: meetingSlots, active_enrollment_count: 1, pattern_source: 'existing_enrollment' })
    }
    placements.push(...observed.values())
  }
  return normalizePlacements(placements)
}

/** normalized_placements: drops empty patterns and merges a default that equals an observed pattern. */
function normalizePlacements(placements: Placement[]): Placement[] {
  const merged = new Map<string, Placement>()
  for (const placement of placements) {
    if (placement.meeting_slots.length === 0) continue
    const key = jsonbOutput([
      placement.course_id, placement.course_name, placement.course_term_policy, placement.class_id, placement.teacher_last_name,
      placement.default_academic_term, placement.academic_term, placement.is_double_period, placement.meeting_slots,
    ])
    const existing = merged.get(key)
    if (!existing) {
      merged.set(key, { ...placement })
      continue
    }
    existing.active_enrollment_count = Math.max(existing.active_enrollment_count, placement.active_enrollment_count)
    if (placement.pattern_source === 'existing_enrollment') existing.pattern_source = 'existing_enrollment'
  }
  return [...merged.values()].sort((left, right) => comparePlacements(left as unknown as JsonObject, right as unknown as JsonObject))
}

/** `order by course_name, teacher_last_name, academic_term, meeting_slots::text, class_id`. */
function comparePlacements(left: JsonObject, right: JsonObject): number {
  for (const key of ['course_name', 'teacher_last_name', 'academic_term'] as const) {
    const difference = compareTextNullsLast(jsonbFieldText(left, key), jsonbFieldText(right, key))
    if (difference !== 0) return difference
  }
  const slots = (section: JsonObject) => {
    const value = jsonbField(section, 'meeting_slots')
    return value === undefined ? null : jsonbOutput(value)
  }
  const slotDifference = compareTextNullsLast(slots(left), slots(right))
  if (slotDifference !== 0) return slotDifference
  return compareTextNullsLast(jsonbFieldText(left, 'class_id'), jsonbFieldText(right, 'class_id'))
}

/** `private.get_schedule_engine_worker_input_unexpanded(p_job_id, p_worker_id)`. */
export function getScheduleEngineWorkerInputUnexpanded(ctx: Ctx, jobId: string | null, workerId: string | null): JsonObject {
  const job = jobId === null ? undefined : ctx.db.get<ScheduleEngineJobRow>('SELECT * FROM schedule_engine_jobs WHERE id = ?', jobId)
  // `worker_id is distinct from nullif(trim(p_worker_id), '')`: a NULL worker never matches a claimed job.
  if (!job || job.status !== 'processing' || job.worker_id !== trimmedOrNull(workerId)) {
    raise(SqlState.forbidden, 'schedule_engine_job_not_claimed_by_worker')
  }
  assertRequestUnchanged(ctx, job)
  return {
    job: {
      id: job.id,
      user_id: job.user_id,
      email_notification: bool(job.email_notification),
      attempt_count: job.attempt_count,
      queued_at: job.queued_at,
      claimed_at: job.claimed_at,
    },
    user: {
      id: job.user_id,
      email: ctx.db.value<string>('SELECT email FROM auth_users WHERE id = ?', job.user_id) ?? null,
    },
    current_schedule: currentSchedule(ctx, job.user_id),
    source_courses: sourceCourses(ctx, job.id),
    replacement_courses: replacementCourses(ctx, job.id),
    available_sections: availableSections(ctx, job),
  }
}

// ------------------------------------------------------------ flexible expansion

const STUDY_HALL_NAMES = ['study hall', 'study hall - nai', 'study hall - nash']

interface RankedSection {
  section: JsonObject
  sourceOrder: number
  generated: boolean
}

/** The legal patterns of a flexible-attendance course at one period. */
function flexibleVariants(section: JsonObject, period: number): { academic_term: string; meeting_slots: MeetingSlot[] }[] {
  const a: MeetingSlot = { day_type: 'A', period_number: period }
  const b: MeetingSlot = { day_type: 'B', period_number: period }
  const variants = [
    { academic_term: 'full_year', meeting_slots: [a] },
    { academic_term: 'full_year', meeting_slots: [b] },
    { academic_term: 'semester_1', meeting_slots: [a, b] },
    { academic_term: 'semester_2', meeting_slots: [a, b] },
  ]
  const courseName = jsonbFieldText(section, 'course_name')
  if (courseName !== null && STUDY_HALL_NAMES.includes(pgLower(courseName))) variants.push({ academic_term: 'full_year', meeting_slots: [a, b] })
  return variants
}

/** generated_sections: each flexible section's legal patterns at every period it meets. */
function generatedSections(section: JsonObject, sourceOrder: number): RankedSection[] {
  if (jsonbFieldText(section, 'course_term_policy') !== 'flexible_attendance') return []
  const slots = jsonbField(section, 'meeting_slots')
  const periods = new Set<number>()
  for (const slot of Array.isArray(slots) ? slots : []) {
    const period = jsonbFieldText(slot, 'period_number')
    if (period !== null && /^[1-9]$/.test(period)) periods.add(Number(period))
  }
  const generated: RankedSection[] = []
  for (const period of periods) {
    for (const variant of flexibleVariants(section, period)) {
      const rest: JsonObject = {}
      for (const [key, value] of Object.entries(section)) {
        if (['academic_term', 'meeting_slots', 'active_enrollment_count', 'pattern_source'].includes(key)) continue
        Object.defineProperty(rest, key, { value, enumerable: true, writable: true, configurable: true })
      }
      generated.push({
        section: { ...rest, academic_term: variant.academic_term, meeting_slots: variant.meeting_slots, active_enrollment_count: 0, pattern_source: 'section_default' },
        sourceOrder,
        generated: true,
      })
    }
  }
  return generated
}

/** The ranking inside one placement key: originals first, observed patterns first, more students first, earlier first. */
function compareRank(left: RankedSection, right: RankedSection): number {
  if (left.generated !== right.generated) return left.generated ? 1 : -1
  const observed = (entry: RankedSection) => (jsonbFieldText(entry.section, 'pattern_source') === 'existing_enrollment' ? 0 : 1)
  if (observed(left) !== observed(right)) return observed(left) - observed(right)
  const count = (entry: RankedSection) => {
    const text = jsonbFieldText(entry.section, 'active_enrollment_count') ?? ''
    return /^[0-9]+$/.test(text) ? Number(text) : 0
  }
  if (count(left) !== count(right)) return count(right) - count(left)
  return left.sourceOrder - right.sourceOrder
}

/**
 * `private.expand_schedule_engine_flexible_sections(payload)`: adds every
 * legal attendance pattern of each flexible-attendance section at the periods
 * it already meets, keeps one entry per (course, class, term, slots), and
 * sorts the list. Other members of the payload are unchanged; a non-array
 * `available_sections` is treated as empty.
 */
export function expandScheduleEngineFlexibleSections(payload: unknown): JsonObject {
  const input: JsonObject = isJsonObject(payload) ? payload : {}
  const listed = jsonbField(input, 'available_sections')
  const sections = (Array.isArray(listed) ? listed : []).map((section, index): RankedSection => ({
    section: section as JsonObject, sourceOrder: index + 1, generated: false,
  }))
  const combined = [...sections, ...sections.flatMap((entry) => generatedSections(entry.section, entry.sourceOrder))]

  // partition by course_id, class_id, academic_term (as text) and meeting_slots (as jsonb, where a missing member is SQL NULL).
  const best = new Map<string, RankedSection>()
  for (const entry of combined) {
    const slots = jsonbField(entry.section, 'meeting_slots')
    const key = jsonbOutput([
      jsonbFieldText(entry.section, 'course_id'), jsonbFieldText(entry.section, 'class_id'),
      jsonbFieldText(entry.section, 'academic_term'), slots === undefined ? { missing: true } : { value: slots },
    ])
    const current = best.get(key)
    if (!current || compareRank(entry, current) < 0) best.set(key, entry)
  }
  const expanded = [...best.values()].map((entry) => entry.section).sort(comparePlacements)
  return { ...input, available_sections: expanded }
}

import { SECONDS, type Ctx } from '../../core/context'
import { ApiError, raise, SqlState } from '../../core/errors'
import { requireActiveUser } from '../../core/guards'
import { normalizeSearch } from '../../core/normalize'
import { consumeRateLimit } from '../../core/rateLimit'
import { canonicalUuid, isUuid } from '../../core/values'
import { updateEnrollment } from '../../tables/classEnrollments'
import { insertClass } from '../../tables/classes'
import { insertClassMeetingSlots } from '../../tables/classMeetingSlots'
import { insertScheduleChangeHistory } from '../../tables/scheduleChangeHistory'
import { assertEnrollmentScheduleAllowed } from './conflicts'
import { addEnrollmentForStudent } from './enrollment'
import {
  assertValidEnrollmentMeetingSlots, classSlotsJson, enrollmentSlotsJson, jsonFieldText, meetingPeriodsEqual, meetingSlotsEqual,
  meetingSlotsHaveMultiplePeriods, toMeetingSlots,
} from './slots'
import { normalizeTeacherLastName } from './teacher'
import { termsOverlap } from './terms'
import { ACADEMIC_TERMS, type AcademicTerm, type CourseTermPolicy, type MeetingSlot } from './types'

/**
 * Replacing a student's whole schedule with the rows they reviewed after a
 * screenshot import, in one transaction: every row is resolved to an existing
 * section (or a new one), the rows are checked against each other, then the
 * current enrollments are deactivated and the new ones added.
 */

const ROW_KEYS = ['existing_class_id', 'course_name_id', 'teacher_last_name', 'academic_term', 'meeting_slots']

function invalidImportSchedule(): never {
  raise(SqlState.check, 'invalid_import_schedule')
}

function isJsonObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** `(text)::uuid`: NULL stays NULL; text that is not a uuid raises 22P02. */
function uuidInput(text: string | null): string | null {
  if (text === null) return null
  if (!isUuid(text)) throw new ApiError(SqlState.invalidText, `invalid input syntax for type uuid: "${text}"`)
  return canonicalUuid(text)
}

/** `(text)::public.academic_term`: NULL stays NULL; an unknown label raises 22P02. */
function academicTermInput(text: string | null): AcademicTerm | null {
  if (text === null) return null
  if (!(ACADEMIC_TERMS as readonly string[]).includes(text)) {
    throw new ApiError(SqlState.invalidText, `invalid input value for enum public.academic_term: "${text}"`)
  }
  return text as AcademicTerm
}

interface RequestedRow {
  existingClassId: string | null
  courseNameId: string | null
  term: AcademicTerm | null
}

/**
 * The casts of one row inside `begin ... exception when invalid_text_representation`:
 * any malformed uuid or term becomes `invalid_import_schedule`.
 */
function castRow(row: Record<string, unknown>): RequestedRow {
  try {
    const existingText = jsonFieldText(row.existing_class_id)
    return {
      existingClassId: uuidInput(existingText === '' ? null : existingText),
      courseNameId: uuidInput(jsonFieldText(row.course_name_id)),
      term: academicTermInput(jsonFieldText(row.academic_term)),
    }
  } catch (error) {
    if (error instanceof ApiError && error.code === SqlState.invalidText) invalidImportSchedule()
    throw error
  }
}

/** `jsonb_agg(... order by day_type, period_number)` over the typed records of validated slots. */
function canonicalSlots(slots: unknown): MeetingSlot[] {
  return toMeetingSlots(slots).sort((left, right) => (left.day_type === right.day_type
    ? left.period_number - right.period_number
    : left.day_type < right.day_type ? -1 : 1))
}

interface ResolvedRow {
  row_number: number
  class_id: string
  course_name_id: string
  teacher_last_name: string
  academic_term: AcademicTerm | null
  meeting_slots: MeetingSlot[]
}

interface CandidateClass {
  id: string
  default_academic_term: AcademicTerm
}

/** Active sections of a course taught by the (normalized) teacher, oldest first. */
function candidateSections(ctx: Ctx, courseNameId: string, normalizedTeacher: string, classId: string | null = null): CandidateClass[] {
  return ctx.db.all<CandidateClass>(
    `SELECT id, default_academic_term FROM classes
     WHERE status = 'active' AND course_name_id = ? AND normalized_teacher_last_name = ? AND (? IS NULL OR id = ?)
     ORDER BY created_at, id`,
    courseNameId, normalizedTeacher, classId, classId,
  )
}

/**
 * The section a row asks for. A chosen existing section must still match
 * course, teacher and pattern (periods only for flexible attendance, exact
 * slots for Lunch, otherwise term and exact slots), or the row is rejected.
 * Without a choice, the oldest section with the same term and slots is used,
 * then (flexible attendance and Lunch) one with the same periods or slots,
 * and otherwise a new section is created.
 */
function resolveSection(
  ctx: Ctx,
  actorId: string,
  requested: RequestedRow & { courseNameId: string },
  policy: CourseTermPolicy,
  teacher: string,
  normalizedTeacher: string,
  slots: MeetingSlot[],
): string {
  const { existingClassId, courseNameId, term } = requested
  if (existingClassId !== null) {
    const match = candidateSections(ctx, courseNameId, normalizedTeacher, existingClassId).find((candidate) => {
      const defaults = classSlotsJson(ctx, candidate.id)
      return (policy === 'flexible_attendance' && meetingPeriodsEqual(defaults, slots))
        || (policy === 'lunch' && meetingSlotsEqual(defaults, slots))
        || (term !== null && candidate.default_academic_term === term && meetingSlotsEqual(defaults, slots))
    })
    if (!match) raise(SqlState.check, 'import_existing_class_mismatch')
    return match.id
  }

  const candidates = candidateSections(ctx, courseNameId, normalizedTeacher)
  let match = candidates.find((candidate) => term !== null && candidate.default_academic_term === term
    && meetingSlotsEqual(classSlotsJson(ctx, candidate.id), slots))
  if (!match && (policy === 'flexible_attendance' || policy === 'lunch')) {
    match = candidates.find((candidate) => (policy === 'flexible_attendance'
      ? meetingPeriodsEqual(classSlotsJson(ctx, candidate.id), slots)
      : meetingSlotsEqual(classSlotsJson(ctx, candidate.id), slots)))
  }
  if (match) return match.id

  const created = insertClass(ctx, {
    course_name_id: courseNameId,
    teacher_last_name: teacher,
    normalized_teacher_last_name: normalizedTeacher,
    default_academic_term: term,
    is_double_period: meetingSlotsHaveMultiplePeriods(slots),
    created_by: actorId,
  })
  insertClassMeetingSlots(ctx, created.id, slots)
  return created.id
}

const SEMESTERS: readonly (AcademicTerm | null)[] = ['semester_1', 'semester_2']

/**
 * Adds a resolved row, or folds it into an earlier row for the same section:
 * a Lunch already listed for the other semester turns that row into a
 * full-year Lunch; any other repeat is `duplicate_import_class`.
 */
function addResolvedRow(resolved: ResolvedRow[], next: ResolvedRow, policy: CourseTermPolicy): void {
  const previous = resolved.filter((row) => row.class_id === next.class_id)
  if (previous.length === 0) {
    resolved.push(next)
    return
  }
  const complementaryLunch = policy === 'lunch' && SEMESTERS.includes(next.academic_term)
    && previous.some((row) => SEMESTERS.includes(row.academic_term) && row.academic_term !== next.academic_term)
  if (!complementaryLunch) raise(SqlState.check, 'duplicate_import_class')
  for (const row of previous) row.academic_term = 'full_year'
}

/** Two rows conflict when their terms overlap and both are Lunches or they share a day and period. */
function assertNoImportConflict(ctx: Ctx, resolved: ResolvedRow[]): void {
  const policyOf = (courseNameId: string) => ctx.db.value<CourseTermPolicy>('SELECT term_policy FROM course_names WHERE id = ?', courseNameId)
  for (const [leftIndex, left] of resolved.entries()) {
    for (const right of resolved.slice(leftIndex + 1)) {
      if (termsOverlap(left.academic_term, right.academic_term) !== true) continue
      const leftPolicy = policyOf(left.course_name_id)
      const rightPolicy = policyOf(right.course_name_id)
      // The original joined `course_names`; a row whose course vanished cannot conflict.
      if (leftPolicy === undefined || rightPolicy === undefined) continue
      const bothLunch = leftPolicy === 'lunch' && rightPolicy === 'lunch'
      const sharedSlot = left.meeting_slots.some((slot) => right.meeting_slots.some((other) =>
        other.day_type === slot.day_type && other.period_number === slot.period_number))
      if (bothLunch || sharedSlot) raise(SqlState.check, 'import_schedule_conflict')
    }
  }
}

interface RemovedEnrollment {
  enrollment_id: string
  class_id: string
  course_name_id: string
  course_name: string
  teacher_last_name: string
  academic_term: AcademicTerm
}

/** Records every active enrollment as removed, then deactivates them. Returns how many there were. */
function removeCurrentSchedule(ctx: Ctx, actorId: string): number {
  const removedCount = ctx.db.value<number>('SELECT count(*) FROM class_enrollments WHERE student_id = ? AND active = 1', actorId) ?? 0
  const current = ctx.db.all<RemovedEnrollment>(
    `SELECT enrollment.id AS enrollment_id, class_record.id AS class_id, course_name.id AS course_name_id,
            course_name.name AS course_name, class_record.teacher_last_name, enrollment.academic_term
     FROM class_enrollments enrollment
     JOIN classes class_record ON class_record.id = enrollment.class_id
     JOIN course_names course_name ON course_name.id = class_record.course_name_id
     WHERE enrollment.student_id = ? AND enrollment.active = 1
     ORDER BY enrollment.created_at, enrollment.id`,
    actorId,
  )
  for (const entry of current) {
    insertScheduleChangeHistory(ctx, {
      student_id: actorId,
      action: 'class_removed',
      previous_value: { ...entry, meeting_slots: enrollmentSlotsJson(ctx, entry.enrollment_id) },
      changed_by: actorId,
    })
  }
  const active = ctx.db.all<{ id: string }>('SELECT id FROM class_enrollments WHERE student_id = ? AND active = 1 ORDER BY created_at, id', actorId)
  for (const { id } of active) updateEnrollment(ctx, id, { active: false, updated_at: ctx.now })
  return removedCount
}

export interface ImportReplacementResult {
  added_count: number
  removed_count: number
}

/**
 * `private.replace_schedule_from_import(input_rows)`: replaces the caller's
 * schedule with 1 to 30 reviewed rows, each exactly
 * `{existing_class_id, course_name_id, teacher_last_name, academic_term, meeting_slots}`.
 * Rate limited (`schedule_import_replace`, 6 an hour). Rows are resolved and
 * validated in order; nothing is written to the student's schedule unless
 * every row passes. Returns how many enrollments were added and removed.
 */
export function replaceScheduleFromImport(ctx: Ctx, inputRows: unknown): ImportReplacementResult[] {
  const actorId = requireActiveUser(ctx)
  consumeRateLimit(ctx, actorId, 'schedule_import_replace', 6, SECONDS.hour)

  if (!Array.isArray(inputRows) || inputRows.length < 1 || inputRows.length > 30) invalidImportSchedule()

  const resolved: ResolvedRow[] = []
  for (const [index, inputRow] of inputRows.entries()) {
    if (!isJsonObject(inputRow) || !ROW_KEYS.every((key) => Object.prototype.hasOwnProperty.call(inputRow, key))
      || Object.keys(inputRow).some((key) => !ROW_KEYS.includes(key))) {
      invalidImportSchedule()
    }
    const requested = castRow(inputRow)
    const teacher = normalizeTeacherLastName(jsonFieldText(inputRow.teacher_last_name))
    const normalizedTeacher = normalizeSearch(teacher)
    const rawSlots = inputRow.meeting_slots
    // `input_row -> 'meeting_slots'` is the jsonb value `null`, not SQL NULL, so `jsonb_to_recordset` rejects it.
    if (rawSlots === null) raise(SqlState.invalidParameter, 'cannot call jsonb_to_recordset on a non-array')

    assertValidEnrollmentMeetingSlots(rawSlots)
    const slots = canonicalSlots(rawSlots)

    const policy = requested.courseNameId === null ? undefined
      : ctx.db.value<CourseTermPolicy>(`SELECT term_policy FROM course_names WHERE id = ? AND status = 'active'`, requested.courseNameId)
    if (policy === undefined) raise(SqlState.notFound, 'active_course_name_not_found')
    const courseNameId = requested.courseNameId as string

    const classId = resolveSection(ctx, actorId, { ...requested, courseNameId }, policy, teacher, normalizedTeacher, slots)
    assertEnrollmentScheduleAllowed(ctx, classId, requested.term, slots)
    addResolvedRow(resolved, {
      row_number: index + 1, class_id: classId, course_name_id: courseNameId, teacher_last_name: teacher,
      academic_term: requested.term, meeting_slots: slots,
    }, policy)
  }

  assertNoImportConflict(ctx, resolved)
  const removedCount = removeCurrentSchedule(ctx, actorId)
  for (const row of resolved) {
    addEnrollmentForStudent(ctx, actorId, row.class_id, row.academic_term, actorId, 'class_added', false, row.meeting_slots)
  }
  return [{ added_count: resolved.length, removed_count: removedCount }]
}

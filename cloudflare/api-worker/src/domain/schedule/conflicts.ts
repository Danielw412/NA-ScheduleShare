import type { Ctx, CtxFlags } from '../../core/context'
import { raise, SqlState } from '../../core/errors'
import { assertValidEnrollmentMeetingSlots, classSlotsJson, enrollmentSlotsJson, meetingSlotsEqual, slotRecords } from './slots'
import { termDiffers, termsOverlap } from './terms'
import type { AcademicTerm, ClassStatus, CourseTermPolicy, DayType } from './types'

/**
 * Whether a student may hold a class in a term with a given attendance
 * pattern, and whether it collides with the rest of their schedule.
 * Conflicts are semester-aware (a full-year entry occupies both semesters)
 * and A/B-day-aware (each day type is its own grid).
 */

const STUDY_HALL_NAMES = new Set(['study hall', 'study hall - nai', 'study hall - nash'])

interface ActiveClassPolicy {
  default_academic_term: AcademicTerm
  term_policy: CourseTermPolicy
  normalized_name: string
}

/**
 * `private.assert_enrollment_schedule_allowed(class_id, term, slots)`: the
 * class and its course must be active, the slots must be a valid pattern, and
 * the term and slots must fit the course's `term_policy`:
 *  - `full_year`, `semester`, `variable_credit`, `versioned`: the section's
 *    own term (full year for `full_year`) and exactly its default slots;
 *  - `flexible_attendance` / `sectioned_attendance` (Gym, Study Hall, ...):
 *    full year meets on one day type only (Study Hall may also meet in the
 *    same period on both days); a semester meets every day in one period.
 *    Sectioned attendance additionally keeps the section's term and slots;
 *  - `lunch`: the same period on both days, matching the section.
 */
export function assertEnrollmentScheduleAllowed(ctx: Ctx, classId: string | null, requestedTerm: AcademicTerm | null, requestedSlots: unknown): void {
  const found = classId === null ? undefined : ctx.db.get<ActiveClassPolicy>(
    `SELECT class_record.default_academic_term, course_name.term_policy, course_name.normalized_name
     FROM classes class_record JOIN course_names course_name ON course_name.id = class_record.course_name_id
     WHERE class_record.id = ? AND class_record.status = 'active' AND course_name.status = 'active'`,
    classId,
  )
  if (!found) raise(SqlState.notFound, 'active_class_not_found')

  assertValidEnrollmentMeetingSlots(requestedSlots)
  const defaultSlots = classSlotsJson(ctx, classId)
  const records = slotRecords(requestedSlots, 'typed')
  const slotCount = records.length
  const aCount = records.filter((record) => record.day_type === 'A').length
  const bCount = records.filter((record) => record.day_type === 'B').length
  const periods = records.map((record) => record.period_number).filter((period): period is number => period !== null)
  const samePeriod = periods.length > 0 && Math.min(...periods) === Math.max(...periods)
  const policy = found.term_policy
  const classTerm = found.default_academic_term

  if (policy === 'full_year') {
    if (termDiffers(requestedTerm, 'full_year')) raise(SqlState.check, 'full_year_course_requires_full_year')
    if (!meetingSlotsEqual(requestedSlots, defaultSlots)) raise(SqlState.check, 'class_meeting_slots_locked')
  } else if (policy === 'semester') {
    if (termDiffers(requestedTerm, classTerm)) raise(SqlState.check, 'semester_course_term_mismatch')
    if (!meetingSlotsEqual(requestedSlots, defaultSlots)) raise(SqlState.check, 'class_meeting_slots_locked')
  } else if (policy === 'variable_credit' || policy === 'versioned') {
    if (termDiffers(requestedTerm, classTerm)) raise(SqlState.check, 'course_version_term_mismatch')
    if (!meetingSlotsEqual(requestedSlots, defaultSlots)) raise(SqlState.check, 'class_meeting_slots_locked')
  } else if (policy === 'flexible_attendance' || policy === 'sectioned_attendance') {
    if (requestedTerm === 'full_year') {
      if (STUDY_HALL_NAMES.has(found.normalized_name)) {
        const oneDay = slotCount === 1 && (aCount === 1 || bCount === 1)
        const bothDaysSamePeriod = slotCount === 2 && aCount === 1 && bCount === 1 && samePeriod
        if (!(oneDay || bothDaysSamePeriod)) raise(SqlState.check, 'full_year_special_requires_one_day')
      } else if (slotCount !== 1 || (aCount !== 1 && bCount !== 1)) {
        raise(SqlState.check, 'full_year_special_requires_one_day')
      }
    } else if (slotCount !== 2 || aCount !== 1 || bCount !== 1) {
      raise(SqlState.check, 'semester_special_requires_every_day')
    } else if (!samePeriod) {
      raise(SqlState.check, 'semester_special_requires_same_period')
    }
    if (policy === 'sectioned_attendance') {
      if (termDiffers(requestedTerm, classTerm)) raise(SqlState.check, 'sectioned_attendance_term_mismatch')
      if (!meetingSlotsEqual(requestedSlots, defaultSlots)) raise(SqlState.check, 'sectioned_attendance_slots_locked')
    }
  } else if (policy === 'lunch') {
    if (slotCount !== 2 || aCount !== 1 || bCount !== 1 || !samePeriod) raise(SqlState.check, 'lunch_requires_same_period_every_day')
    if (!meetingSlotsEqual(requestedSlots, defaultSlots)) raise(SqlState.check, 'lunch_period_does_not_match_section')
  }
}

interface ExistingEnrollment {
  id: string
  academic_term: AcademicTerm
  term_policy: CourseTermPolicy
}

/**
 * `private.assert_no_schedule_conflict(student, class, term, excluded_enrollment, allow_conflict, slots)`:
 * validates the requested pattern (the class's default slots when `slots` is
 * NULL), then rejects a second Lunch in an overlapping term
 * (`lunch_schedule_conflict`) and any shared day/period with another active
 * enrollment in an overlapping term (`schedule_conflict`). `allowConflict` is
 * accepted and ignored, as in the original.
 */
export function assertNoScheduleConflict(
  ctx: Ctx,
  studentId: string | null,
  classId: string | null,
  term: AcademicTerm | null,
  excludedEnrollmentId: string | null,
  allowConflict: boolean | null,
  slots: unknown,
): void {
  void allowConflict
  const resolvedSlots = slots ?? classSlotsJson(ctx, classId)
  assertEnrollmentScheduleAllowed(ctx, classId, term, resolvedSlots)

  const targetPolicy = classId === null ? undefined : ctx.db.value<CourseTermPolicy>(
    `SELECT course_name.term_policy FROM classes class_record
     JOIN course_names course_name ON course_name.id = class_record.course_name_id WHERE class_record.id = ?`,
    classId,
  )
  const others = studentId === null ? [] : ctx.db.all<ExistingEnrollment>(
    `SELECT existing.id, existing.academic_term, existing_course.term_policy
     FROM class_enrollments existing
     JOIN classes existing_class ON existing_class.id = existing.class_id
     JOIN course_names existing_course ON existing_course.id = existing_class.course_name_id
     WHERE existing.student_id = ? AND existing.active = 1`,
    studentId,
  ).filter((existing) => existing.id !== excludedEnrollmentId && termsOverlap(existing.academic_term, term) === true)

  if (targetPolicy === 'lunch' && others.some((existing) => existing.term_policy === 'lunch')) {
    raise(SqlState.check, 'lunch_schedule_conflict')
  }

  const requested = slotRecords(resolvedSlots, 'typed')
  for (const existing of others) {
    const taken = ctx.db.all<{ day_type: DayType; period_number: number }>(
      'SELECT day_type, period_number FROM class_enrollment_meeting_slots WHERE enrollment_id = ?',
      existing.id,
    )
    if (taken.some((slot) => requested.some((next) => next.day_type === slot.day_type && next.period_number === slot.period_number))) {
      raise(SqlState.check, 'schedule_conflict')
    }
  }
}

/**
 * Deferred constraint triggers fired once per queued row event at commit, in
 * the order the events happened. The first registration of a key keeps its
 * place in the queue; later writes to the same row do not move it.
 */
const deferredKeys = new WeakMap<CtxFlags, Set<string>>()

function deferOnce(ctx: Ctx, key: string, check: () => void): void {
  let keys = deferredKeys.get(ctx.flags)
  if (!keys) {
    keys = new Set()
    deferredKeys.set(ctx.flags, keys)
  }
  if (keys.has(key)) return
  keys.add(key)
  ctx.atCommit(key, check)
}

/**
 * `private.validate_enrollment_schedule()` (deferred constraint trigger): at
 * commit, an enrollment that still exists and is active must have an allowed,
 * conflict-free pattern. Queue it for every enrollment insert, every update of
 * `class_id`, `academic_term` or `active`, and every change to its slots.
 */
export function queueEnrollmentScheduleValidation(ctx: Ctx, enrollmentId: string): void {
  deferOnce(ctx, `validate_enrollment_schedule:${enrollmentId}`, () => validateEnrollmentSchedule(ctx, enrollmentId))
}

/** The check `queueEnrollmentScheduleValidation` runs at commit. */
export function validateEnrollmentSchedule(ctx: Ctx, enrollmentId: string): void {
  const enrollment = ctx.db.get<{ id: string; student_id: string; class_id: string; academic_term: AcademicTerm; active: number }>(
    'SELECT id, student_id, class_id, academic_term, active FROM class_enrollments WHERE id = ?',
    enrollmentId,
  )
  if (!enrollment || enrollment.active !== 1) return
  const slots = enrollmentSlotsJson(ctx, enrollment.id)
  assertEnrollmentScheduleAllowed(ctx, enrollment.class_id, enrollment.academic_term, slots)
  assertNoScheduleConflict(ctx, enrollment.student_id, enrollment.class_id, enrollment.academic_term, enrollment.id, false, slots)
}

/**
 * `private.validate_class_has_meeting_slots()` (deferred constraint trigger):
 * at commit, an active class must have at least one default slot. Queue it
 * for every class insert, every update of `status`, and every change to the
 * class's slots.
 */
export function queueClassMeetingSlotsValidation(ctx: Ctx, classId: string): void {
  deferOnce(ctx, `validate_class_has_meeting_slots:${classId}`, () => validateClassHasMeetingSlots(ctx, classId))
}

/** The check `queueClassMeetingSlotsValidation` runs at commit. */
export function validateClassHasMeetingSlots(ctx: Ctx, classId: string): void {
  const status = ctx.db.value<ClassStatus>('SELECT status FROM classes WHERE id = ?', classId)
  if (status !== 'active') return
  if (ctx.db.get('SELECT 1 FROM class_meeting_slots WHERE class_id = ?', classId) === undefined) {
    raise(SqlState.check, 'meeting_slots_required')
  }
}

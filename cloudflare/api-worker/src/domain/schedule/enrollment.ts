import { SECONDS, type Ctx } from '../../core/context'
import { raise, SqlState } from '../../core/errors'
import { requireActiveUser } from '../../core/guards'
import { charLength, normalizeSearch } from '../../core/normalize'
import { consumeRateLimit } from '../../core/rateLimit'
import { normalizeCourseDisplay } from '../catalog/courses'
import { deleteEnrollmentMeetingSlots, insertEnrollmentMeetingSlots } from '../../tables/classEnrollmentMeetingSlots'
import { getEnrollment, insertEnrollment, updateEnrollment } from '../../tables/classEnrollments'
import { insertClass } from '../../tables/classes'
import { insertClassMeetingSlots } from '../../tables/classMeetingSlots'
import { insertCourseName } from '../../tables/courseNames'
import { insertScheduleChangeHistory } from '../../tables/scheduleChangeHistory'
import { assertEnrollmentScheduleAllowed, assertNoScheduleConflict } from './conflicts'
import {
  assertValidEnrollmentMeetingSlots, assertValidMeetingSlots, classSlotsJson, enrollmentSlotsJson,
  meetingPeriodsEqual, meetingSlotsEqual, meetingSlotsHaveMultiplePeriods, toMeetingSlots,
} from './slots'
import { normalizeTeacherLastName } from './teacher'
import type { AcademicTerm, CourseTermPolicy, MeetingSlot, ScheduleAction } from './types'

/**
 * Adding classes to and removing them from a student's own schedule.
 */

/** `private.has_active_enrollment(user_id)`: the user has at least one active enrollment. */
export function hasActiveEnrollment(ctx: Ctx, userId: string | null): boolean {
  if (userId === null) return false
  return ctx.db.get('SELECT 1 FROM class_enrollments WHERE student_id = ? AND active = 1', userId) !== undefined
}

/** `private.is_enrolled_in_class(user_id, class_id)`: the user is actively enrolled in the class. */
export function isEnrolledInClass(ctx: Ctx, userId: string | null, classId: string | null): boolean {
  if (userId === null || classId === null) return false
  return ctx.db.get('SELECT 1 FROM class_enrollments WHERE student_id = ? AND class_id = ? AND active = 1', userId, classId) !== undefined
}

export interface ScheduleLogEntry {
  enrollment_id: string
  class_id: string
  course_name_id: string
  course_name: string
  teacher_last_name: string
  academic_term: AcademicTerm
  meeting_slots: MeetingSlot[]
}

/**
 * `private.current_schedule_log_snapshot(user_id)`: the student's active
 * enrollments in active classes, ordered by course name, teacher, term and
 * enrollment id, for activity-log metadata.
 */
export function currentScheduleLogSnapshot(ctx: Ctx, userId: string | null): ScheduleLogEntry[] {
  if (userId === null) return []
  return ctx.db.all<Omit<ScheduleLogEntry, 'meeting_slots'>>(
    `SELECT enrollment.id AS enrollment_id, class_record.id AS class_id, course.id AS course_name_id, course.name AS course_name,
            class_record.teacher_last_name, enrollment.academic_term
     FROM class_enrollments enrollment
     JOIN classes class_record ON class_record.id = enrollment.class_id
     JOIN course_names course ON course.id = class_record.course_name_id
     WHERE enrollment.student_id = ? AND enrollment.active = 1 AND class_record.status = 'active'
     ORDER BY course.name, class_record.teacher_last_name, enrollment.academic_term, enrollment.id`,
    userId,
  ).map((entry) => ({ ...entry, meeting_slots: enrollmentSlotsJson(ctx, entry.enrollment_id) }))
}

/**
 * `private.set_enrollment_meeting_slots(enrollment_id, slots)`: replaces an
 * enrollment's own slots with a validated pattern.
 */
export function setEnrollmentMeetingSlots(ctx: Ctx, enrollmentId: string, slots: unknown): void {
  assertValidEnrollmentMeetingSlots(slots)
  deleteEnrollmentMeetingSlots(ctx, enrollmentId)
  insertEnrollmentMeetingSlots(ctx, enrollmentId, toMeetingSlots(slots))
}

interface ClassSnapshotSource {
  class_id: string
  course_name_id: string
  course_name: string
  teacher_last_name: string
}

function classSnapshotSource(ctx: Ctx, classId: string): ClassSnapshotSource | undefined {
  return ctx.db.get<ClassSnapshotSource>(
    `SELECT class_record.id AS class_id, course_name.id AS course_name_id, course_name.name AS course_name, class_record.teacher_last_name
     FROM classes class_record JOIN course_names course_name ON course_name.id = class_record.course_name_id
     WHERE class_record.id = ?`,
    classId,
  )
}

const SEMESTERS: readonly (AcademicTerm | null)[] = ['semester_1', 'semester_2']

/**
 * `private.add_enrollment_for_student(student, class, term, actor, history_action, allow_conflict, slots)`:
 * enrolls a student in an active section with the given pattern (the
 * section's default slots when `slots` is NULL), reactivating an earlier
 * enrollment in the same section. A Lunch taken for one semester and then
 * added again for the other becomes one full-year enrollment. Records the
 * addition in the schedule history and returns the enrollment id.
 */
export function addEnrollmentForStudent(
  ctx: Ctx,
  studentId: string,
  classId: string | null,
  term: AcademicTerm | null,
  actorId: string | null,
  historyAction: ScheduleAction,
  allowConflict: boolean | null = false,
  slots: unknown = null,
): string {
  const active = classId === null ? undefined : ctx.db.get(
    `SELECT 1 FROM classes class_record JOIN course_names course_name ON course_name.id = class_record.course_name_id
     WHERE class_record.id = ? AND class_record.status = 'active' AND course_name.status = 'active'`,
    classId,
  )
  if (!active) raise(SqlState.notFound, 'active_class_not_found')
  const targetClassId = classId as string

  const resolvedSlots = slots ?? classSlotsJson(ctx, targetClassId)
  assertEnrollmentScheduleAllowed(ctx, targetClassId, term, resolvedSlots)

  const prior = ctx.db.get<{ id: string; academic_term: AcademicTerm; term_policy: CourseTermPolicy }>(
    `SELECT enrollment.id, enrollment.academic_term, course_name.term_policy
     FROM class_enrollments enrollment
     JOIN classes class_record ON class_record.id = enrollment.class_id
     JOIN course_names course_name ON course_name.id = class_record.course_name_id
     WHERE enrollment.student_id = ? AND enrollment.class_id = ?`,
    studentId, targetClassId,
  )
  let targetTerm = term
  if (prior?.term_policy === 'lunch' && SEMESTERS.includes(prior.academic_term) && SEMESTERS.includes(targetTerm)
    && prior.academic_term !== targetTerm) {
    targetTerm = 'full_year'
    assertEnrollmentScheduleAllowed(ctx, targetClassId, targetTerm, resolvedSlots)
  }

  assertNoScheduleConflict(ctx, studentId, targetClassId, targetTerm, prior?.id ?? null, allowConflict, resolvedSlots)

  const { row: enrollment } = insertEnrollment(
    ctx,
    { student_id: studentId, class_id: targetClassId, academic_term: targetTerm, active: true },
    { onConflictStudentClass: (_existing, excluded) => ({ academic_term: excluded.academic_term, active: true, updated_at: ctx.now }) },
  )
  setEnrollmentMeetingSlots(ctx, enrollment.id, resolvedSlots)

  const source = classSnapshotSource(ctx, targetClassId)
  const snapshot = source
    ? {
      enrollment_id: enrollment.id, class_id: source.class_id, course_name_id: source.course_name_id, course_name: source.course_name,
      teacher_last_name: source.teacher_last_name, academic_term: targetTerm, meeting_slots: resolvedSlots,
    }
    : null
  insertScheduleChangeHistory(ctx, { student_id: studentId, action: historyAction, new_value: snapshot, changed_by: actorId })
  return enrollment.id
}

function activeCoursePolicy(ctx: Ctx, courseNameId: string | null): CourseTermPolicy | undefined {
  if (courseNameId === null) return undefined
  return ctx.db.value<CourseTermPolicy>(`SELECT term_policy FROM course_names WHERE id = ? AND status = 'active'`, courseNameId)
}

/**
 * `private.create_class_and_enroll_without_full_year_lunch(...)`: enrolls the
 * caller in the section matching course, teacher, term and slots, creating
 * the section (and, when confirmed, a new course name) if none exists.
 * Section creation is rate limited (`class_create`). Flexible-attendance
 * sections match on periods only; others on term and exact slots.
 */
export function createClassAndEnrollWithoutFullYearLunch(
  ctx: Ctx,
  courseNameId: string | null,
  newCourseName: string | null,
  teacherLastName: string | null,
  term: AcademicTerm | null,
  isDouble: boolean | null,
  meetingSlots: unknown,
  confirmedNoCourseMatch: boolean | null,
): string {
  const actorId = requireActiveUser(ctx)
  consumeRateLimit(ctx, actorId, 'class_create', 8, SECONDS.hour)
  assertValidMeetingSlots(meetingSlots, isDouble)
  assertValidEnrollmentMeetingSlots(meetingSlots)
  const isDoublePeriod = meetingSlotsHaveMultiplePeriods(meetingSlots)
  const teacher = normalizeTeacherLastName(teacherLastName)
  const normalizedTeacher = normalizeSearch(teacher)

  if (courseNameId !== null && normalizeSearch(newCourseName) !== '') raise(SqlState.check, 'select_or_create_one_course_name')

  let selectedCourseNameId = courseNameId
  if (courseNameId === null) {
    // `if not confirmed then raise`: NULL is not false, so an unanswered confirmation passes.
    if (confirmedNoCourseMatch === false) raise(SqlState.check, 'course_name_duplicate_confirmation_required')
    const displayName = normalizeCourseDisplay(newCourseName)
    const length = charLength(displayName)
    if (length < 2 || length > 120) raise(SqlState.check, 'course_name_required')
    const { row } = insertCourseName(
      ctx,
      { name: displayName, normalized_name: normalizeSearch(displayName), status: 'active', source: 'user', created_by: actorId },
      { onConflictNormalizedName: (existing) => ({ name: existing.name }) },
    )
    selectedCourseNameId = row.id
  }

  const policy = activeCoursePolicy(ctx, selectedCourseNameId)
  if (policy === undefined) raise(SqlState.notFound, 'active_course_name_not_found')
  const courseId = selectedCourseNameId as string

  const candidates = ctx.db.all<{ id: string; default_academic_term: AcademicTerm }>(
    `SELECT id, default_academic_term FROM classes
     WHERE status = 'active' AND course_name_id = ? AND normalized_teacher_last_name = ?
     ORDER BY created_at, id`,
    courseId, normalizedTeacher,
  )
  const match = candidates.find((candidate) => policy === 'flexible_attendance'
    ? meetingPeriodsEqual(classSlotsJson(ctx, candidate.id), meetingSlots)
    : term !== null && candidate.default_academic_term === term && meetingSlotsEqual(classSlotsJson(ctx, candidate.id), meetingSlots))

  let classId = match?.id
  if (classId === undefined) {
    const created = insertClass(ctx, {
      course_name_id: courseId, teacher_last_name: teacher, normalized_teacher_last_name: normalizedTeacher,
      default_academic_term: term, is_double_period: isDoublePeriod, created_by: actorId,
    })
    insertClassMeetingSlots(ctx, created.id, toMeetingSlots(meetingSlots))
    classId = created.id
  }
  return addEnrollmentForStudent(ctx, actorId, classId, term, actorId, 'class_added', false, meetingSlots)
}

/**
 * `private.create_class_and_enroll(...)`: as above, except that a full-year
 * Lunch is stored as matching Semester 1 and Semester 2 enrollments. Returns
 * the (first) enrollment id.
 */
export function createClassAndEnroll(
  ctx: Ctx,
  courseNameId: string | null,
  newCourseName: string | null,
  teacherLastName: string | null,
  term: AcademicTerm | null,
  isDouble: boolean | null,
  meetingSlots: unknown,
  confirmedNoCourseMatch: boolean | null,
): string {
  const policy = activeCoursePolicy(ctx, courseNameId)
  if (policy === 'lunch' && term === 'full_year') {
    const semesterOne = createClassAndEnrollWithoutFullYearLunch(
      ctx, courseNameId, newCourseName, teacherLastName, 'semester_1', isDouble, meetingSlots, confirmedNoCourseMatch,
    )
    createClassAndEnrollWithoutFullYearLunch(ctx, courseNameId, newCourseName, teacherLastName, 'semester_2', isDouble, meetingSlots, confirmedNoCourseMatch)
    return semesterOne
  }
  return createClassAndEnrollWithoutFullYearLunch(ctx, courseNameId, newCourseName, teacherLastName, term, isDouble, meetingSlots, confirmedNoCourseMatch)
}

/** `private.enroll_in_class_without_full_year_lunch(class, term, allow_conflict, slots)`: enrolls the caller in an existing section. */
export function enrollInClassWithoutFullYearLunch(ctx: Ctx, classId: string | null, term: AcademicTerm | null, allowConflict: boolean | null, slots: unknown): string {
  const actorId = requireActiveUser(ctx)
  return addEnrollmentForStudent(ctx, actorId, classId, term, actorId, 'class_added', allowConflict, slots)
}

/**
 * `private.enroll_in_class(class, term, allow_conflict, slots)`: enrolls the
 * caller in an existing section. A full-year Lunch is stored as matching
 * Semester 1 and Semester 2 sections (found or created). Returns the (first)
 * enrollment id.
 */
export function enrollInClass(ctx: Ctx, classId: string | null, term: AcademicTerm | null, allowConflict: boolean | null, slots: unknown): string {
  const selected = classId === null ? undefined : ctx.db.get<{ term_policy: CourseTermPolicy; course_name_id: string; teacher_last_name: string }>(
    `SELECT course_name.term_policy, class_record.course_name_id, class_record.teacher_last_name
     FROM classes class_record JOIN course_names course_name ON course_name.id = class_record.course_name_id
     WHERE class_record.id = ? AND class_record.status = 'active' AND course_name.status = 'active'`,
    classId,
  )
  if (selected?.term_policy === 'lunch' && term === 'full_year') {
    const resolvedSlots = slots ?? classSlotsJson(ctx, classId)
    const semesterOne = createClassAndEnrollWithoutFullYearLunch(
      ctx, selected.course_name_id, null, selected.teacher_last_name, 'semester_1', false, resolvedSlots, false,
    )
    createClassAndEnrollWithoutFullYearLunch(ctx, selected.course_name_id, null, selected.teacher_last_name, 'semester_2', false, resolvedSlots, false)
    return semesterOne
  }
  return enrollInClassWithoutFullYearLunch(ctx, classId, term, allowConflict, slots)
}

interface RemovalSnapshot {
  enrollment_id: string
  class_id: string
  course_name_id: string
  course_name: string
  academic_term: AcademicTerm
}

/** The paired opposite-semester Lunch removed together with `existing`, if any. */
function pairedLunchEnrollment(ctx: Ctx, actorId: string, existing: { id: string; academic_term: AcademicTerm }): string | null {
  const ownSlots = enrollmentSlotsJson(ctx, existing.id)
  const samePeriodBothDays = ownSlots.length === 2 && new Set(ownSlots.map((slot) => slot.day_type)).size === 2
    && new Set(ownSlots.map((slot) => slot.period_number)).size === 1
  if (!samePeriodBothDays) return null
  const targetPeriod = ownSlots[0].period_number
  const oppositeTerm: AcademicTerm = existing.academic_term === 'semester_1' ? 'semester_2' : 'semester_1'
  const candidates = ctx.db.all<{ id: string }>(
    `SELECT candidate.id
     FROM class_enrollments candidate
     JOIN classes candidate_class ON candidate_class.id = candidate.class_id
     JOIN course_names candidate_course ON candidate_course.id = candidate_class.course_name_id
     WHERE candidate.student_id = ? AND candidate.active = 1 AND candidate.id <> ? AND candidate.academic_term = ?
       AND candidate_course.term_policy = 'lunch'
     ORDER BY candidate.created_at DESC, candidate.id`,
    actorId, existing.id, oppositeTerm,
  )
  const paired = candidates.find((candidate) => {
    const slots = enrollmentSlotsJson(ctx, candidate.id)
    return slots.length === 2 && new Set(slots.map((slot) => slot.day_type)).size === 2
      && slots.every((slot) => slot.period_number === targetPeriod)
  })
  return paired?.id ?? null
}

/**
 * `private.remove_enrollment(enrollment_id)`: deactivates one of the caller's
 * active enrollments. Removing one semester of a same-period Lunch also
 * removes the matching opposite-semester Lunch. Each removal is recorded in
 * the schedule history.
 */
export function removeEnrollment(ctx: Ctx, enrollmentId: string | null): void {
  const actorId = requireActiveUser(ctx)
  const existing = enrollmentId === null ? undefined : getEnrollment(ctx, enrollmentId)
  if (!existing || existing.student_id !== actorId || existing.active !== 1) raise(SqlState.notFound, 'active_enrollment_not_found')

  const policy = ctx.db.value<CourseTermPolicy>(
    `SELECT course_name.term_policy FROM classes class_record
     JOIN course_names course_name ON course_name.id = class_record.course_name_id WHERE class_record.id = ?`,
    existing.class_id,
  )
  let pairedId: string | null = null
  if (policy === 'lunch' && (existing.academic_term === 'semester_1' || existing.academic_term === 'semester_2')) {
    pairedId = pairedLunchEnrollment(ctx, actorId, existing)
  }

  for (const id of pairedId === null ? [existing.id] : [existing.id, pairedId]) {
    const snapshot = ctx.db.get<RemovalSnapshot>(
      `SELECT enrollment.id AS enrollment_id, class_record.id AS class_id, course_name.id AS course_name_id,
              course_name.name AS course_name, enrollment.academic_term
       FROM class_enrollments enrollment
       JOIN classes class_record ON class_record.id = enrollment.class_id
       JOIN course_names course_name ON course_name.id = class_record.course_name_id
       WHERE enrollment.id = ? AND enrollment.active = 1`,
      id,
    )
    if (!snapshot) continue
    updateEnrollment(ctx, id, { active: false })
    insertScheduleChangeHistory(ctx, { student_id: actorId, action: 'class_removed', previous_value: snapshot, changed_by: actorId })
  }
}

import type { Ctx } from '../../core/context'
import { raise, SqlState } from '../../core/errors'
import { requireActiveUser } from '../../core/guards'
import { getEnrollment, insertEnrollment, updateEnrollment, type EnrollmentRow } from '../../tables/classEnrollments'
import { insertScheduleChangeHistory } from '../../tables/scheduleChangeHistory'
import { assertEnrollmentScheduleAllowed, assertNoScheduleConflict } from './conflicts'
import { createClassAndEnroll, enrollInClass, removeEnrollment, setEnrollmentMeetingSlots } from './enrollment'
import { classSlotsJson, enrollmentSlotsJson, meetingSlotsEqual } from './slots'
import type { AcademicTerm, CourseTermPolicy, MeetingSlot } from './types'

/**
 * Changing a class already on a student's own schedule: its term and
 * pattern, swapping it for another section, and clearing the schedule.
 */

/** The caller's active enrollment, or `active_enrollment_not_found` (P0002). */
function activeOwnEnrollment(ctx: Ctx, actorId: string, enrollmentId: string | null): EnrollmentRow {
  const existing = enrollmentId === null ? undefined : getEnrollment(ctx, enrollmentId)
  if (!existing || existing.student_id !== actorId || existing.active !== 1) raise(SqlState.notFound, 'active_enrollment_not_found')
  return existing
}

/**
 * `private.update_enrollment_schedule(enrollment_id, term, slots)`: changes
 * the term and/or attendance pattern of one of the caller's enrollments,
 * recording `term_changed` (the term changed) or `meeting_slots_changed`.
 * Nothing is written when both are unchanged.
 */
export function updateEnrollmentSchedule(ctx: Ctx, enrollmentId: string | null, nextTerm: AcademicTerm | null, nextSlots: unknown): void {
  const actorId = requireActiveUser(ctx)
  const existing = activeOwnEnrollment(ctx, actorId, enrollmentId)

  const previousSlots = enrollmentSlotsJson(ctx, existing.id)
  assertEnrollmentScheduleAllowed(ctx, existing.class_id, nextTerm, nextSlots)
  assertNoScheduleConflict(ctx, actorId, existing.class_id, nextTerm, existing.id, false, nextSlots)

  // `existing.academic_term = next_term and ...`: a NULL term is never equal.
  if (nextTerm !== null && existing.academic_term === nextTerm && meetingSlotsEqual(previousSlots, nextSlots)) return

  const courseName = ctx.db.value<string>(
    `SELECT course_name.name FROM classes class_record
     JOIN course_names course_name ON course_name.id = class_record.course_name_id WHERE class_record.id = ?`,
    existing.class_id,
  ) ?? null

  updateEnrollment(ctx, existing.id, { academic_term: nextTerm })
  setEnrollmentMeetingSlots(ctx, existing.id, nextSlots)

  insertScheduleChangeHistory(ctx, {
    student_id: actorId,
    action: existing.academic_term !== nextTerm ? 'term_changed' : 'meeting_slots_changed',
    previous_value: {
      enrollment_id: existing.id, class_id: existing.class_id, course_name: courseName,
      academic_term: existing.academic_term, meeting_slots: previousSlots,
    },
    new_value: {
      enrollment_id: existing.id, class_id: existing.class_id, course_name: courseName,
      academic_term: nextTerm, meeting_slots: nextSlots,
    },
    changed_by: actorId,
  })
}

/** `private.update_enrollment_term(enrollment_id, term)`: changes the term and keeps the enrollment's own slots. */
export function updateEnrollmentTerm(ctx: Ctx, enrollmentId: string | null, nextTerm: AcademicTerm | null): void {
  const currentSlots = enrollmentSlotsJson(ctx, enrollmentId)
  updateEnrollmentSchedule(ctx, enrollmentId, nextTerm, currentSlots)
}

interface ClassSnapshot {
  class_id: string
  course_name_id: string
  course_name: string
  teacher_last_name: string
}

function classSnapshot(ctx: Ctx, classId: string | null): ClassSnapshot | undefined {
  if (classId === null) return undefined
  return ctx.db.get<ClassSnapshot>(
    `SELECT class_record.id AS class_id, course_name.id AS course_name_id, course_name.name AS course_name, class_record.teacher_last_name
     FROM classes class_record JOIN course_names course_name ON course_name.id = class_record.course_name_id
     WHERE class_record.id = ?`,
    classId,
  )
}

/**
 * `private.replace_enrollment_without_full_year_lunch(enrollment_id, class_id, term, allow_conflict, slots)`:
 * swaps one of the caller's enrollments for another section (its default
 * slots when `slots` is NULL), reactivating an earlier enrollment in that
 * section, and records `class_replaced`. Choosing the same section only
 * updates its term and pattern. Returns the enrollment id now in use.
 */
export function replaceEnrollmentWithoutFullYearLunch(
  ctx: Ctx,
  enrollmentId: string | null,
  replacementClassId: string | null,
  replacementTerm: AcademicTerm | null,
  allowConflict: boolean | null,
  replacementSlots: unknown,
): string {
  const actorId = requireActiveUser(ctx)
  const existing = activeOwnEnrollment(ctx, actorId, enrollmentId)

  const resolvedSlots = replacementSlots ?? classSlotsJson(ctx, replacementClassId)
  if (existing.class_id === replacementClassId) {
    updateEnrollmentSchedule(ctx, existing.id, replacementTerm, resolvedSlots)
    return existing.id
  }

  assertEnrollmentScheduleAllowed(ctx, replacementClassId, replacementTerm, resolvedSlots)
  assertNoScheduleConflict(ctx, actorId, replacementClassId, replacementTerm, existing.id, allowConflict, resolvedSlots)

  const previous = classSnapshot(ctx, existing.class_id)
  const previousSnapshot = previous
    ? {
      enrollment_id: existing.id, ...previous,
      academic_term: existing.academic_term, meeting_slots: enrollmentSlotsJson(ctx, existing.id),
    }
    : null

  updateEnrollment(ctx, existing.id, { active: false })
  const { row: next } = insertEnrollment(
    ctx,
    { student_id: actorId, class_id: replacementClassId, academic_term: replacementTerm, active: true },
    { onConflictStudentClass: (_existing, excluded) => ({ academic_term: excluded.academic_term, active: true, updated_at: ctx.now }) },
  )
  setEnrollmentMeetingSlots(ctx, next.id, resolvedSlots)

  const replacement = classSnapshot(ctx, replacementClassId)
  const nextSnapshot = replacement
    ? { enrollment_id: next.id, ...replacement, academic_term: replacementTerm, meeting_slots: resolvedSlots }
    : null
  insertScheduleChangeHistory(ctx, {
    student_id: actorId, action: 'class_replaced', previous_value: previousSnapshot, new_value: nextSnapshot, changed_by: actorId,
  })
  return next.id
}

/**
 * `private.replace_enrollment(enrollment_id, class_id, term, allow_conflict, slots)`:
 * as above, except that replacing with a full-year Lunch removes the old
 * enrollment and enrolls in matching Semester 1 and Semester 2 Lunches.
 */
export function replaceEnrollment(
  ctx: Ctx,
  enrollmentId: string | null,
  replacementClassId: string | null,
  replacementTerm: AcademicTerm | null,
  allowConflict: boolean | null,
  replacementSlots: unknown,
): string {
  const policy = replacementClassId === null ? undefined : ctx.db.value<CourseTermPolicy>(
    `SELECT course_name.term_policy FROM classes class_record
     JOIN course_names course_name ON course_name.id = class_record.course_name_id
     WHERE class_record.id = ? AND class_record.status = 'active' AND course_name.status = 'active'`,
    replacementClassId,
  )
  if (policy === 'lunch' && replacementTerm === 'full_year') {
    removeEnrollment(ctx, enrollmentId)
    return enrollInClass(ctx, replacementClassId, replacementTerm, allowConflict, replacementSlots)
  }
  return replaceEnrollmentWithoutFullYearLunch(ctx, enrollmentId, replacementClassId, replacementTerm, allowConflict, replacementSlots)
}

/**
 * `private.create_class_and_replace_enrollment(enrollment_id, ...)`: removes
 * one of the caller's enrollments and enrolls in a matching or newly created
 * section in the same transaction, so a failure keeps the old enrollment.
 */
export function createClassAndReplaceEnrollment(
  ctx: Ctx,
  enrollmentId: string | null,
  courseNameId: string | null,
  newCourseName: string | null,
  teacherLastName: string | null,
  term: AcademicTerm | null,
  isDouble: boolean | null,
  meetingSlots: unknown,
  confirmedNoCourseMatch: boolean | null,
): string {
  const actorId = requireActiveUser(ctx)
  activeOwnEnrollment(ctx, actorId, enrollmentId)
  removeEnrollment(ctx, enrollmentId)
  return createClassAndEnroll(ctx, courseNameId, newCourseName, teacherLastName, term, isDouble, meetingSlots, confirmedNoCourseMatch)
}

interface ClearedEnrollment {
  enrollment_id: string
  class_id: string
  course_name_id: string
  course_name: string
  teacher_last_name: string
  academic_term: AcademicTerm
}

/**
 * `private.clear_my_schedule()`: deactivates every active enrollment of the
 * caller, recording each as `class_removed` with the section's default
 * slots. Shared sections are untouched. Returns the number removed.
 */
export function clearMySchedule(ctx: Ctx): number {
  const actorId = requireActiveUser(ctx)
  const removedCount = ctx.db.value<number>('SELECT count(*) FROM class_enrollments WHERE student_id = ? AND active = 1', actorId) ?? 0

  const cleared = ctx.db.all<ClearedEnrollment>(
    `SELECT enrollment.id AS enrollment_id, class_record.id AS class_id, course_name.id AS course_name_id,
            course_name.name AS course_name, class_record.teacher_last_name, enrollment.academic_term
     FROM class_enrollments enrollment
     JOIN classes class_record ON class_record.id = enrollment.class_id
     JOIN course_names course_name ON course_name.id = class_record.course_name_id
     WHERE enrollment.student_id = ? AND enrollment.active = 1
     ORDER BY enrollment.created_at, enrollment.id`,
    actorId,
  )
  for (const entry of cleared) {
    const meetingSlots: MeetingSlot[] = classSlotsJson(ctx, entry.class_id)
    insertScheduleChangeHistory(ctx, {
      student_id: actorId, action: 'class_removed', previous_value: { ...entry, meeting_slots: meetingSlots }, changed_by: actorId,
    })
  }

  const active = ctx.db.all<{ id: string }>(
    'SELECT id FROM class_enrollments WHERE student_id = ? AND active = 1 ORDER BY created_at, id',
    actorId,
  )
  for (const { id } of active) updateEnrollment(ctx, id, { active: false, updated_at: ctx.now })
  return removedCount
}

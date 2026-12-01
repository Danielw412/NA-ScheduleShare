import type { Ctx } from '../../core/context'
import { raise, SqlState } from '../../core/errors'
import { writeAudit } from '../../core/eventLog'
import { requireAdmin } from '../../core/guards'
import { charLength, trimSpaces } from '../../core/normalize'
import { bool } from '../../core/values'
import { deleteClassMeetingSlotsForClass, insertClassMeetingSlots, listClassMeetingSlots } from '../../tables/classMeetingSlots'
import {
  deactivateActiveEnrollmentsForClass, deleteEnrollmentsForClass, updateEnrollment, type EnrollmentRow,
} from '../../tables/classEnrollments'
import { deleteClass, getClass, updateClass, type ClassRow } from '../../tables/classes'
import { insertScheduleChangeHistory } from '../../tables/scheduleChangeHistory'
import { assertEnrollmentScheduleAllowed } from '../schedule/conflicts'
import { addEnrollmentForStudent, setEnrollmentMeetingSlots } from '../schedule/enrollment'
import { coalesceDuplicateClassesForCourse, mergeClassRecords } from '../schedule/merge'
import {
  assertValidEnrollmentMeetingSlots, assertValidMeetingSlots, classSlotsJson, enrollmentSlotsJson,
  meetingSlotsHaveMultiplePeriods, slotRecords, toMeetingSlots,
} from '../schedule/slots'
import { normalizeTeacherLastName } from '../schedule/teacher'
import { termDiffers, termsOverlap } from '../schedule/terms'
import type { AcademicTerm, ClassStatus, CourseTermPolicy, DayType, MeetingSlot } from '../schedule/types'

/**
 * Administrator tools for shared class sections: listing, editing,
 * archiving, permanently deleting and merging sections, and changing one
 * student's enrollment. Each change is audited; every affected student gets
 * a schedule history row.
 */

/** `char_length(trim(coalesce(action_reason, ''))) < 3`. */
function reasonTooShort(reason: string | null): boolean {
  return charLength(trimSpaces(reason ?? '')) < 3
}

/** `to_jsonb(class_row)`: every column, in table order. */
function classJson(row: ClassRow): Record<string, unknown> {
  return {
    id: row.id,
    teacher_last_name: row.teacher_last_name,
    normalized_teacher_last_name: row.normalized_teacher_last_name,
    default_academic_term: row.default_academic_term,
    is_double_period: bool(row.is_double_period),
    status: row.status,
    created_by: row.created_by,
    created_at: row.created_at,
    updated_at: row.updated_at,
    course_name_id: row.course_name_id,
  }
}

function courseNameOf(ctx: Ctx, row: ClassRow): string {
  return ctx.db.value<string>('SELECT name FROM course_names WHERE id = ?', row.course_name_id) as string
}

function activeEnrollments(ctx: Ctx, classId: string): EnrollmentRow[] {
  return ctx.db.all<EnrollmentRow>('SELECT * FROM class_enrollments WHERE class_id = ? AND active = 1 ORDER BY created_at, id', classId)
}

function count(ctx: Ctx, sql: string, id: string): number {
  return ctx.db.value<number>(sql, id) ?? 0
}

// ------------------------------------------------------------ listing

export interface AdminClass {
  class_id: string
  course_name_id: string
  course_name: string
  teacher_last_name: string
  default_academic_term: AcademicTerm
  is_double_period: boolean
  status: ClassStatus
  meeting_slots: MeetingSlot[]
  active_enrollment_count: number
  total_enrollment_count: number
  report_count: number
  created_by: string | null
  created_at: string
  updated_at: string
}

interface AdminClassRow extends Omit<AdminClass, 'is_double_period' | 'meeting_slots'> {
  is_double_period: number
}

function slotsByClass(ctx: Ctx): Map<string, MeetingSlot[]> {
  const grouped = new Map<string, MeetingSlot[]>()
  for (const slot of ctx.db.all<MeetingSlot & { class_id: string }>(
    'SELECT class_id, day_type, period_number FROM class_meeting_slots ORDER BY class_id, day_type, period_number',
  )) {
    const entry = { day_type: slot.day_type, period_number: slot.period_number }
    const list = grouped.get(slot.class_id)
    if (list) list.push(entry)
    else grouped.set(slot.class_id, [entry])
  }
  return grouped
}

/** `private.admin_list_classes()`: every section with its default slots and usage counts, by course name then teacher. */
export function adminListClasses(ctx: Ctx): AdminClass[] {
  requireAdmin(ctx)
  const slots = slotsByClass(ctx)
  return ctx.db.all<AdminClassRow>(
    `SELECT c.id AS class_id, cn.id AS course_name_id, cn.name AS course_name, c.teacher_last_name, c.default_academic_term,
            c.is_double_period, c.status,
            (SELECT count(*) FROM class_enrollments e WHERE e.class_id = c.id AND e.active = 1) AS active_enrollment_count,
            (SELECT count(*) FROM class_enrollments e WHERE e.class_id = c.id) AS total_enrollment_count,
            (SELECT count(*) FROM reports r WHERE r.reported_class_id = c.id) AS report_count,
            c.created_by, c.created_at, c.updated_at
     FROM classes c JOIN course_names cn ON cn.id = c.course_name_id
     ORDER BY cn.name, c.teacher_last_name`,
  ).map((row) => ({
    class_id: row.class_id,
    course_name_id: row.course_name_id,
    course_name: row.course_name,
    teacher_last_name: row.teacher_last_name,
    default_academic_term: row.default_academic_term,
    is_double_period: bool(row.is_double_period) === true,
    status: row.status,
    meeting_slots: slots.get(row.class_id) ?? [],
    active_enrollment_count: row.active_enrollment_count,
    total_enrollment_count: row.total_enrollment_count,
    report_count: row.report_count,
    created_by: row.created_by,
    created_at: row.created_at,
    updated_at: row.updated_at,
  }))
}

// ------------------------------------------------------------ archiving and deleting

/**
 * `private.admin_archive_class(class_id, action_reason)`: retires a section.
 * Every active enrollment is deactivated with an `admin_schedule_change`
 * history row; the section keeps its rows.
 */
export function adminArchiveClass(ctx: Ctx, classId: string | null, reason: string | null): void {
  const actorId = requireAdmin(ctx)
  const row = classId === null ? undefined : getClass(ctx, classId)
  if (!row) raise(SqlState.notFound, 'class_not_found')
  if (reasonTooShort(reason)) raise(SqlState.check, 'class_archive_reason_required')
  const courseName = courseNameOf(ctx, row)
  const before = { class: classJson(row), course_name: courseName }

  for (const enrollment of activeEnrollments(ctx, row.id)) {
    insertScheduleChangeHistory(ctx, {
      student_id: enrollment.student_id,
      action: 'admin_schedule_change',
      previous_value: { enrollment_id: enrollment.id, class_id: row.id, course_name: courseName, active: true },
      new_value: { enrollment_id: enrollment.id, class_id: row.id, course_name: courseName, active: false, reason },
      changed_by: actorId,
    })
  }
  deactivateActiveEnrollmentsForClass(ctx, row.id)
  updateClass(ctx, row.id, { status: 'archived' })
  writeAudit(ctx, {
    actorId, action: 'class_archived', targetType: 'class', targetId: row.id,
    before, after: { status: 'archived' }, reason,
  })
}

/**
 * `private.admin_delete_class_section(class_id, action_reason)`: removes a
 * section for good. Active students get a history row, reports keep the
 * course name as a snapshot, and the audit row is written before the section,
 * its slots and its enrollments are deleted.
 */
export function adminDeleteClassSection(ctx: Ctx, classId: string | null, reason: string | null): void {
  const actorId = requireAdmin(ctx)
  if (reasonTooShort(reason)) raise(SqlState.check, 'class_delete_reason_required')
  const row = classId === null ? undefined : getClass(ctx, classId)
  if (!row) raise(SqlState.notFound, 'class_not_found')
  const courseName = courseNameOf(ctx, row)
  const before = {
    class: classJson(row),
    course_name: courseName,
    meeting_slots: listClassMeetingSlots(ctx, row.id).map((slot) => ({
      id: slot.id, class_id: slot.class_id, day_type: slot.day_type, period_number: slot.period_number, created_at: slot.created_at,
    })),
    enrollment_count: count(ctx, 'SELECT count(*) FROM class_enrollments WHERE class_id = ?', row.id),
    report_count: count(ctx, 'SELECT count(*) FROM reports WHERE reported_class_id = ?', row.id),
  }

  for (const enrollment of activeEnrollments(ctx, row.id)) {
    insertScheduleChangeHistory(ctx, {
      student_id: enrollment.student_id,
      action: 'admin_schedule_change',
      previous_value: {
        enrollment_id: enrollment.id, class_id: row.id, course_name: courseName, academic_term: enrollment.academic_term,
        active: bool(enrollment.active),
      },
      new_value: { class_id: row.id, course_name: courseName, permanently_deleted: true, reason },
      changed_by: actorId,
    })
  }
  // `reports` had no triggers.
  ctx.db.run(
    `UPDATE reports SET reported_course_name_snapshot = coalesce(reported_course_name_snapshot, ?), reported_class_id = NULL
     WHERE reported_class_id = ?`,
    courseName, row.id,
  )
  writeAudit(ctx, {
    actorId, action: 'class_permanently_deleted', targetType: 'class', targetId: row.id,
    before, after: { permanently_deleted: true }, reason,
  })

  updateClass(ctx, row.id, { status: 'archived' })
  deleteClassMeetingSlotsForClass(ctx, row.id)
  deleteEnrollmentsForClass(ctx, row.id)
  deleteClass(ctx, row.id)
}

// ------------------------------------------------------------ merging

/** `private.admin_merge_classes(canonical_class_id, duplicate_class_id, action_reason)`: folds a duplicate section into another. */
export function adminMergeClasses(ctx: Ctx, canonicalClassId: string | null, duplicateClassId: string | null, reason: string | null): void {
  const actorId = requireAdmin(ctx)
  mergeClassRecords(ctx, canonicalClassId, duplicateClassId, actorId, reason)
}

/**
 * `private.admin_coalesce_duplicate_classes_for_course(course_name_id, action_reason)`:
 * merges the identical active sections of one course and returns how many
 * were merged. It has no route of its own: `admin_update_class` and
 * `admin_merge_course_names` run it after their main change.
 */
export function adminCoalesceDuplicateClassesForCourse(ctx: Ctx, courseNameId: string | null, reason: string | null): number {
  const actorId = requireAdmin(ctx)
  return coalesceDuplicateClassesForCourse(ctx, courseNameId, actorId, reason)
}

// ------------------------------------------------------------ one student's enrollment

/**
 * `private.admin_set_enrollment(student_id, class_id, term, next_active, allow_conflict, action_reason)`:
 * enrolls a student in a section (with its default slots) or deactivates
 * their active enrollment in it. Anything but `true` deactivates.
 */
export function adminSetEnrollment(
  ctx: Ctx,
  studentId: string | null,
  classId: string | null,
  term: AcademicTerm | null,
  nextActive: boolean | null,
  allowConflict: boolean | null,
  reason: string | null,
): void {
  const actorId = requireAdmin(ctx)
  let enrollmentId: string
  if (nextActive === true) {
    // A NULL student passes every check and fails the NOT NULL constraint when the enrollment is inserted, as in the original.
    enrollmentId = addEnrollmentForStudent(ctx, studentId as string, classId, term, actorId, 'admin_schedule_change', allowConflict)
  } else {
    const found = studentId === null || classId === null ? undefined : ctx.db.value<string>(
      'SELECT id FROM class_enrollments WHERE student_id = ? AND class_id = ? AND active = 1',
      studentId, classId,
    )
    if (found === undefined) raise(SqlState.notFound, 'active_enrollment_not_found')
    enrollmentId = found
    updateEnrollment(ctx, enrollmentId, { active: false })
    insertScheduleChangeHistory(ctx, {
      student_id: studentId,
      action: 'admin_schedule_change',
      previous_value: { enrollment_id: enrollmentId, class_id: classId, active: true },
      new_value: { active: false, reason },
      changed_by: actorId,
    })
  }
  writeAudit(ctx, {
    actorId, action: 'administrative_schedule_change', targetType: 'enrollment', targetId: enrollmentId,
    before: null, after: { student_id: studentId, class_id: classId, active: nextActive }, reason,
  })
}

// ------------------------------------------------------------ editing

/** `{class, course_name, meeting_slots}`, the snapshot `admin_update_class` audits before and after. */
function classEditSnapshot(ctx: Ctx, row: ClassRow): Record<string, unknown> {
  return { class: classJson(row), course_name: courseNameOf(ctx, row), meeting_slots: classSlotsJson(ctx, row.id) }
}

/**
 * The term an enrollment of the edited section ends up in: students of
 * flexible-attendance and Lunch sections keep their own term, a full-year
 * course is always full year, everything else follows the section.
 */
function effectiveTerm(policy: CourseTermPolicy, enrollmentTerm: AcademicTerm, nextTerm: AcademicTerm | null): AcademicTerm | null {
  if (policy === 'flexible_attendance' || policy === 'lunch') return enrollmentTerm
  if (policy === 'full_year') return 'full_year'
  return nextTerm
}

/**
 * Whether the edit would make an active student of the section collide with
 * another of their active enrollments: the new slots (or, for flexible
 * attendance, the student's own slots) against the other enrollment's slots,
 * in overlapping terms.
 */
function editCreatesConflict(ctx: Ctx, classId: string, policy: CourseTermPolicy, nextTerm: AcademicTerm | null, nextSlots: unknown): boolean {
  const sectionSlots = slotRecords(nextSlots, 'typed')
  for (const edited of activeEnrollments(ctx, classId)) {
    const requested = policy === 'flexible_attendance' ? enrollmentSlotsJson(ctx, edited.id) : sectionSlots
    const term = effectiveTerm(policy, edited.academic_term, nextTerm)
    const others = ctx.db.all<{ id: string; academic_term: AcademicTerm }>(
      'SELECT id, academic_term FROM class_enrollments WHERE student_id = ? AND active = 1 AND class_id <> ?',
      edited.student_id, classId,
    )
    for (const other of others) {
      if (termsOverlap(term, other.academic_term) !== true) continue
      const taken = ctx.db.all<{ day_type: DayType; period_number: number }>(
        'SELECT day_type, period_number FROM class_enrollment_meeting_slots WHERE enrollment_id = ?',
        other.id,
      )
      if (taken.some((slot) => requested.some((next) => next.day_type === slot.day_type && next.period_number === slot.period_number))) return true
    }
  }
  return false
}

/**
 * `private.admin_update_class(class_id, course_name_id, teacher_last_name, term, is_double, slots, action_reason)`:
 * edits an active section in place (its id, and so every enrollment, is
 * kept). The new course must be active and the term must fit its policy; the
 * edit may not create a conflict for any enrolled student. Active students'
 * terms and slots follow the section (flexible-attendance students keep
 * their own slots, flexible and Lunch students their own term), each gets a
 * `meeting_slots_changed` history row, and the edit is audited.
 */
export function adminUpdateClass(
  ctx: Ctx,
  classId: string | null,
  nextCourseNameId: string | null,
  nextTeacherLastName: string | null,
  nextTerm: AcademicTerm | null,
  nextIsDouble: boolean | null,
  nextSlots: unknown,
  reason: string | null,
): void {
  const actorId = requireAdmin(ctx)
  const current = classId === null ? undefined : getClass(ctx, classId)
  if (!current) raise(SqlState.notFound, 'class_not_found')
  const before = classEditSnapshot(ctx, current)
  if (current.status !== 'active') raise(SqlState.check, 'only_active_classes_can_be_edited')

  const policy = nextCourseNameId === null ? undefined : ctx.db.value<CourseTermPolicy>(
    `SELECT term_policy FROM course_names WHERE id = ? AND status = 'active'`,
    nextCourseNameId,
  )
  if (policy === undefined) raise(SqlState.notFound, 'active_course_name_not_found')
  const teacherLastName = normalizeTeacherLastName(nextTeacherLastName)
  if (reasonTooShort(reason)) raise(SqlState.check, 'class_edit_reason_required')
  assertValidMeetingSlots(nextSlots, nextIsDouble)
  assertValidEnrollmentMeetingSlots(nextSlots)
  const isDouble = meetingSlotsHaveMultiplePeriods(nextSlots)

  if (policy === 'full_year' && termDiffers(nextTerm, 'full_year')) raise(SqlState.check, 'full_year_course_requires_full_year')
  if (policy === 'semester' && nextTerm === 'full_year') raise(SqlState.check, 'half_credit_course_requires_semester')
  if (editCreatesConflict(ctx, current.id, policy, nextTerm, nextSlots)) raise(SqlState.check, 'class_edit_schedule_conflict')

  updateClass(ctx, current.id, {
    course_name_id: nextCourseNameId as string,
    teacher_last_name: teacherLastName,
    default_academic_term: nextTerm,
    is_double_period: isDouble,
  })
  deleteClassMeetingSlotsForClass(ctx, current.id)
  insertClassMeetingSlots(ctx, current.id, toMeetingSlots(nextSlots))

  for (const enrollment of activeEnrollments(ctx, current.id)) {
    const term = effectiveTerm(policy, enrollment.academic_term, nextTerm)
    const slots = policy === 'flexible_attendance' ? enrollmentSlotsJson(ctx, enrollment.id) : nextSlots
    updateEnrollment(ctx, enrollment.id, { academic_term: term })
    if (policy !== 'flexible_attendance') setEnrollmentMeetingSlots(ctx, enrollment.id, slots)
    assertEnrollmentScheduleAllowed(ctx, current.id, term, slots)
  }

  const after = classEditSnapshot(ctx, getClass(ctx, current.id) as ClassRow)
  for (const enrollment of activeEnrollments(ctx, current.id)) {
    insertScheduleChangeHistory(ctx, {
      student_id: enrollment.student_id, action: 'meeting_slots_changed', previous_value: before, new_value: after, changed_by: actorId,
    })
  }
  writeAudit(ctx, {
    actorId, action: 'class_edited', targetType: 'class', targetId: current.id, before, after, reason,
  })
}

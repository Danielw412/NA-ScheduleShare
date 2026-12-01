import type { Ctx } from '../../core/context'
import { raise, SqlState } from '../../core/errors'
import { isActiveUser, isAdmin, requireActiveUser } from '../../core/guards'
import { bool } from '../../core/values'
import type { PrivacySetting } from '../../tables/profiles'
import { compareText } from './text'
import {
  canViewFullSchedule,
  canViewRosterMember,
  hasActiveEnrollment,
  isEnrolledInClass,
  sharedMeetingCondition,
  termsOverlap,
} from './visibility'

/**
 * Reading other students' schedules and class rosters.
 */

// ------------------------------------------------------------ visible schedule

export interface MeetingSlot {
  day_type: string
  period_number: number
}

export interface VisibleScheduleRow {
  enrollment_id: string
  class_id: string
  course_name_id: string
  course_name: string
  course_term_policy: string
  teacher_last_name: string
  academic_term: string
  is_double_period: boolean
  meeting_slots: MeetingSlot[]
  created_at: string
}

interface VisibleScheduleSlotRow {
  enrollment_id: string
  class_id: string
  course_name_id: string
  course_name: string
  course_term_policy: string
  teacher_last_name: string
  academic_term: string
  is_double_period: number
  created_at: string
  day_type: string
  period_number: number
}

/**
 * `private.get_visible_schedule(target_student_id)`: the student's active
 * enrollments in active classes, one row per enrollment with its meeting
 * slots, when the caller may see that student's full schedule.
 */
export function getVisibleSchedule(ctx: Ctx, targetStudentId: string | null): VisibleScheduleRow[] {
  const actorId = requireActiveUser(ctx)
  if (!canViewFullSchedule(ctx, actorId, targetStudentId)) raise(SqlState.forbidden, 'schedule_not_visible')

  // Slots are ordered by day type then period, as `jsonb_agg(... order by day_type, period_number)`.
  const slotRows = ctx.db.all<VisibleScheduleSlotRow>(
    `SELECT enrollment.id AS enrollment_id, class_record.id AS class_id, course_name.id AS course_name_id,
            course_name.name AS course_name, course_name.term_policy AS course_term_policy,
            class_record.teacher_last_name, enrollment.academic_term, class_record.is_double_period,
            enrollment.created_at, enrollment_slot.day_type, enrollment_slot.period_number
     FROM class_enrollments enrollment
     JOIN classes class_record ON class_record.id = enrollment.class_id AND class_record.status = 'active'
     JOIN course_names course_name ON course_name.id = class_record.course_name_id
     JOIN class_enrollment_meeting_slots enrollment_slot ON enrollment_slot.enrollment_id = enrollment.id
     WHERE enrollment.student_id = ? AND enrollment.active = 1
     ORDER BY enrollment.id, enrollment_slot.day_type, enrollment_slot.period_number`,
    targetStudentId,
  )

  const byEnrollment = new Map<string, { row: VisibleScheduleRow; firstPeriod: number }>()
  for (const slot of slotRows) {
    let entry = byEnrollment.get(slot.enrollment_id)
    if (!entry) {
      entry = {
        row: {
          enrollment_id: slot.enrollment_id,
          class_id: slot.class_id,
          course_name_id: slot.course_name_id,
          course_name: slot.course_name,
          course_term_policy: slot.course_term_policy,
          teacher_last_name: slot.teacher_last_name,
          academic_term: slot.academic_term,
          is_double_period: bool(slot.is_double_period) === true,
          meeting_slots: [],
          created_at: slot.created_at,
        },
        firstPeriod: slot.period_number,
      }
      byEnrollment.set(slot.enrollment_id, entry)
    }
    entry.row.meeting_slots.push({ day_type: slot.day_type, period_number: slot.period_number })
    entry.firstPeriod = Math.min(entry.firstPeriod, slot.period_number)
  }

  // order by min(enrollment_slot.period_number), course_name.name
  return [...byEnrollment.values()]
    .sort((left, right) => left.firstPeriod - right.firstPeriod || compareText(left.row.course_name, right.row.course_name))
    .map((entry) => entry.row)
}

// ------------------------------------------------------------ classmates

export interface ClassmateRow {
  student_id: string
  full_name: string
  grade: number | null
  privacy_setting: PrivacySetting
  shared_course_names: string[]
  can_view_schedule: boolean
}

/**
 * `private.get_classmates()`: every active student who meets together with
 * the caller in an active class, with the shared course names, most shared
 * classes first.
 */
export function getClassmates(ctx: Ctx): ClassmateRow[] {
  const actorId = requireActiveUser(ctx)
  if (!hasActiveEnrollment(ctx, actorId) && !isAdmin(ctx, actorId)) raise(SqlState.forbidden, 'schedule_required_for_discovery')

  const pairs = ctx.db.all<{ student_id: string; class_id: string; course_name: string; full_name: string; grade: number | null; privacy_setting: PrivacySetting }>(
    `SELECT theirs.student_id, mine.class_id, course_name.name AS course_name,
            profile.full_name, profile.grade, profile.privacy_setting
     FROM class_enrollments mine
     JOIN class_enrollments theirs
       ON theirs.class_id = mine.class_id AND theirs.active = 1 AND theirs.student_id <> ?
     JOIN classes class_record ON class_record.id = mine.class_id AND class_record.status = 'active'
     JOIN course_names course_name ON course_name.id = class_record.course_name_id
     JOIN profiles profile ON profile.id = theirs.student_id
     WHERE mine.student_id = ? AND mine.active = 1
       AND ${sharedMeetingCondition('mine', 'theirs')}`,
    actorId, actorId,
  )

  const byStudent = new Map<string, { row: Omit<ClassmateRow, 'shared_course_names' | 'can_view_schedule'>; classes: Set<string>; courses: Set<string> }>()
  for (const pair of pairs) {
    if (!isActiveUser(ctx, pair.student_id)) continue
    let entry = byStudent.get(pair.student_id)
    if (!entry) {
      entry = {
        row: { student_id: pair.student_id, full_name: pair.full_name, grade: pair.grade, privacy_setting: pair.privacy_setting },
        classes: new Set(),
        courses: new Set(),
      }
      byStudent.set(pair.student_id, entry)
    }
    entry.classes.add(pair.class_id)
    entry.courses.add(pair.course_name)
  }

  // order by count(distinct mine.class_id) desc, profile.full_name
  return [...byStudent.values()]
    .sort((left, right) => right.classes.size - left.classes.size || compareText(left.row.full_name, right.row.full_name))
    .map((entry) => ({
      ...entry.row,
      shared_course_names: [...entry.courses].sort(compareText),
      can_view_schedule: canViewFullSchedule(ctx, actorId, entry.row.student_id),
    }))
}

// ------------------------------------------------------------ class roster

export interface ClassMemberRow {
  student_id: string
  full_name: string
  grade: number | null
  privacy_setting: PrivacySetting
  can_view_schedule: boolean
}

interface RosterCandidate {
  enrollment_id: string
  academic_term: string
  student_id: string
  full_name: string
  grade: number | null
  privacy_setting: PrivacySetting
}

/**
 * `private.get_class_members(target_class_id, target_day_type, target_period_number)`:
 * the roster of an active class. Flexible-attendance classes are listed per
 * meeting (day and period), and only students who attend that meeting in an
 * overlapping term are included.
 */
export function getClassMembers(ctx: Ctx, targetClassId: string | null, targetDayType: string | null, targetPeriodNumber: number | null): ClassMemberRow[] {
  const actorId = requireActiveUser(ctx)

  const target = ctx.db.get<{ default_academic_term: string; term_policy: string }>(
    `SELECT class_record.default_academic_term, course_name.term_policy
     FROM classes class_record
     JOIN course_names course_name ON course_name.id = class_record.course_name_id
     WHERE class_record.id = ? AND class_record.status = 'active' AND course_name.status = 'active'`,
    targetClassId,
  )
  if (!target) raise(SqlState.notFound, 'class_not_found')
  const classId = targetClassId as string
  const flexible = target.term_policy === 'flexible_attendance'

  let contextTerm: string | null = null
  let actorAttendsMeeting = false
  if (flexible) {
    if (targetDayType === null || targetPeriodNumber === null) raise(SqlState.check, 'meeting_context_required')
    const meetingExists = ctx.db.get('SELECT 1 FROM class_meeting_slots WHERE class_id = ? AND period_number = ?', classId, targetPeriodNumber)
    if (!meetingExists) raise(SqlState.notFound, 'class_meeting_not_found')
    const actorTerm = ctx.db.value<string>(
      'SELECT academic_term FROM class_enrollments WHERE student_id = ? AND class_id = ? AND active = 1 LIMIT 1',
      actorId, classId,
    ) ?? null
    contextTerm = isAdmin(ctx, actorId) ? 'full_year' : actorTerm ?? target.default_academic_term
    actorAttendsMeeting = ctx.db.get(
      `SELECT 1 FROM class_enrollments enrollment
       JOIN class_enrollment_meeting_slots enrollment_slot
         ON enrollment_slot.enrollment_id = enrollment.id AND enrollment_slot.day_type = ? AND enrollment_slot.period_number = ?
       WHERE enrollment.student_id = ? AND enrollment.class_id = ? AND enrollment.active = 1`,
      targetDayType, targetPeriodNumber, actorId, classId,
    ) !== undefined
  }

  const candidates = ctx.db.all<RosterCandidate>(
    `SELECT enrollment.id AS enrollment_id, enrollment.academic_term, profile.id AS student_id,
            profile.full_name, profile.grade, profile.privacy_setting
     FROM class_enrollments enrollment
     JOIN profiles profile ON profile.id = enrollment.student_id
     WHERE enrollment.class_id = ? AND enrollment.active = 1`,
    classId,
  )

  const actorIsAdmin = isAdmin(ctx, actorId)
  const attendsMeeting = (enrollmentId: string): boolean => ctx.db.get(
    'SELECT 1 FROM class_enrollment_meeting_slots WHERE enrollment_id = ? AND day_type = ? AND period_number = ?',
    enrollmentId, targetDayType, targetPeriodNumber,
  ) !== undefined
  const visible = (member: RosterCandidate): boolean => {
    if (actorIsAdmin) return true
    if (!isActiveUser(ctx, member.student_id)) return false
    if (flexible) return member.privacy_setting === 'school' || actorAttendsMeeting
    return canViewRosterMember(ctx, actorId, member.student_id) || isEnrolledInClass(ctx, actorId, classId)
  }

  return candidates
    .filter((member) => !flexible || (termsOverlap(member.academic_term, contextTerm) && attendsMeeting(member.enrollment_id)))
    .filter(visible)
    .sort((left, right) => compareText(left.full_name, right.full_name))
    .map((member) => ({
      student_id: member.student_id,
      full_name: member.full_name,
      grade: member.grade,
      privacy_setting: member.privacy_setting,
      can_view_schedule: canViewFullSchedule(ctx, actorId, member.student_id),
    }))
}

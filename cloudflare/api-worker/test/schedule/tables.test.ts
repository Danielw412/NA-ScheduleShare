import { expect, test } from 'vitest'
import { createAuthUser } from '../../src/auth/users'
import { createClock, type Ctx } from '../../src/core/context'
import { ApiError } from '../../src/core/errors'
import { applyMigrations } from '../../src/db/migrate'
import { migrations } from '../../src/db/migrations'
import { inTransaction } from '../../src/rpc/execute'
import { isLunchCourse, isTermFlexibleCourse, specialCourseTeacherNotApplicable } from '../../src/domain/catalog/courses'
import { assertEnrollmentScheduleAllowed, assertNoScheduleConflict } from '../../src/domain/schedule/conflicts'
import { currentScheduleLogSnapshot, hasActiveEnrollment, isEnrolledInClass } from '../../src/domain/schedule/enrollment'
import {
  assertValidEnrollmentMeetingSlots, assertValidMeetingSlots, classSlotsJson, enrollmentSlotsJson, meetingPeriodsEqual, meetingSlotsEqual,
} from '../../src/domain/schedule/slots'
import { assertEnrollmentTermAllowed, termsOverlap } from '../../src/domain/schedule/terms'
import { deleteEnrollmentMeetingSlots } from '../../src/tables/classEnrollmentMeetingSlots'
import {
  deactivateActiveEnrollmentsForClass, deactivateActiveEnrollmentsForStudent, deleteEnrollment, deleteEnrollmentsForClass,
  deleteEnrollmentsForStudent, insertEnrollment, updateEnrollment,
} from '../../src/tables/classEnrollments'
import { deleteClass, insertClass, reassignClassesToCourseName, updateClass } from '../../src/tables/classes'
import {
  deleteClassMeetingSlot, deleteClassMeetingSlotsForClass, insertClassMeetingSlot, insertClassMeetingSlots, updateClassMeetingSlot,
} from '../../src/tables/classMeetingSlots'
import { deleteCourseNameAlias, insertCourseNameAlias, reassignCourseNameAliases, updateCourseNameAlias } from '../../src/tables/courseNameAliases'
import { deleteCourseName, getCourseNameByNormalizedName, insertCourseName, updateCourseName } from '../../src/tables/courseNames'
import { insertScheduleChangeHistory } from '../../src/tables/scheduleChangeHistory'
import type { DayType } from '../../src/domain/schedule/types'
import { openNodeDb, type NodeDb } from '../support/nodeDb'
import { Oracle } from '../support/oracle'

/**
 * Trigger parity: the same writes performed as plain SQL on the original
 * database (where the triggers run) and through the table helpers on the
 * port, one transaction per step. Every step's outcome and the final table
 * contents and activity log must be identical. Ids are fixed so rows compare
 * directly.
 */

const U1 = '00000000-0000-4000-8000-000000000001'
const U2 = '00000000-0000-4000-8000-000000000002'
const ADMIN = '00000000-0000-4000-8000-000000000003'
const C1 = 'c0000000-0000-4000-8000-000000000001'
const C2 = 'c0000000-0000-4000-8000-000000000002'
const C3 = 'c0000000-0000-4000-8000-000000000003'
const C9 = 'c0000000-0000-4000-8000-000000000009'
const ALIAS = 'a1000000-0000-4000-8000-000000000001'
const X1 = 'd0000000-0000-4000-8000-000000000001'
const X2 = 'd0000000-0000-4000-8000-000000000002'
const X3 = 'd0000000-0000-4000-8000-000000000003'
const X4 = 'd0000000-0000-4000-8000-000000000004'
const X5 = 'd0000000-0000-4000-8000-000000000005'
const E1 = 'e0000000-0000-4000-8000-000000000001'
const E2 = 'e0000000-0000-4000-8000-000000000002'
const E3 = 'e0000000-0000-4000-8000-000000000003'
const E5 = 'e0000000-0000-4000-8000-000000000005'
const E7 = 'e0000000-0000-4000-8000-000000000007'

type Caller = string | null

interface Step {
  label: string
  /** The signed-in user (`auth.uid()`), or null for the server. */
  as: Caller
  /** A read whose single `value` column is compared with what `port` returns. */
  query?: boolean
  pg: string
  port: (ctx: Ctx) => unknown
}

const slot = (code: string) => ({ day_type: code[0] as DayType, period_number: Number(code.slice(1)) })

function slotIdOf(ctx: Ctx, classId: string, code: string): string {
  const { day_type, period_number } = slot(code)
  return ctx.db.value<string>('SELECT id FROM class_meeting_slots WHERE class_id = ? AND day_type = ? AND period_number = ?', classId, day_type, period_number) as string
}

const STUDY_HALL = `(select id from public.course_names where normalized_name = 'study hall - nash')`

const A1 = { day_type: 'A', period_number: 1 }
const B1 = { day_type: 'B', period_number: 1 }
const SLOT_PAIRS: [unknown, unknown][] = [
  [[A1, B1], [B1, A1]],
  [[A1], [A1, B1]],
  [[A1, B1], [{ day_type: 'A', period_number: 2 }, { day_type: 'B', period_number: 2 }]],
  [[A1], [B1]],
  [null, []],
  [null, null],
  [[{ day_type: 'A' }], [{ day_type: 'A' }]],
  [[{ day_type: 'B', period_number: '1' }], [B1]],
  [[A1, A1], [A1, B1]],
]

/** `private.assert_*` calls and their ports; each must succeed or fail identically. */
const ASSERTIONS: [string, (ctx: Ctx) => unknown][] = [
  [`private.assert_valid_meeting_slots('[{"day_type":"A","period_number":1},{"day_type":"A","period_number":2}]', true)`,
    () => assertValidMeetingSlots([A1, { day_type: 'A', period_number: 2 }], true)],
  [`private.assert_valid_meeting_slots('[{"day_type":"A","period_number":1},{"day_type":"A","period_number":2}]', false)`,
    () => assertValidMeetingSlots([A1, { day_type: 'A', period_number: 2 }], false)],
  [`private.assert_valid_meeting_slots('[{"day_type":"A","period_number":"x"}]', false)`, () => assertValidMeetingSlots([{ day_type: 'A', period_number: 'x' }], false)],
  [`private.assert_valid_meeting_slots('[{"day_type":"A","period_number":" +0b11 "}]', false)`, () => assertValidMeetingSlots([{ day_type: 'A', period_number: ' +0b11 ' }], false)],
  [`private.assert_valid_meeting_slots('[{"day_type":"A","period_number":"1__0"}]', false)`, () => assertValidMeetingSlots([{ day_type: 'A', period_number: '1__0' }], false)],
  [`private.assert_valid_meeting_slots('[{"day_type":"A","period_number":true}]', false)`, () => assertValidMeetingSlots([{ day_type: 'A', period_number: true }], false)],
  [`private.assert_valid_meeting_slots('[{"day_type":"A","period_number":{"x":[1, "a"]}}]', false)`, () => assertValidMeetingSlots([{ day_type: 'A', period_number: { x: [1, 'a'] } }], false)],
  [`private.assert_valid_enrollment_meeting_slots('{"a":1}')`, () => assertValidEnrollmentMeetingSlots({ a: 1 })],
  [`private.assert_valid_enrollment_meeting_slots('[1]')`, () => assertValidEnrollmentMeetingSlots([1])],
  [`private.assert_valid_enrollment_meeting_slots('[{"day_type":"a","period_number":1}]')`, () => assertValidEnrollmentMeetingSlots([{ day_type: 'a', period_number: 1 }])],
  [`private.assert_valid_enrollment_meeting_slots('[{"day_type":"A","period_number":40000}]')`, () => assertValidEnrollmentMeetingSlots([{ day_type: 'A', period_number: 40000 }])],
  [`private.assert_valid_enrollment_meeting_slots('[{"day_type":"A","period_number":3},{"day_type":"A","period_number":4},{"day_type":"B","period_number":9}]')`,
    () => assertValidEnrollmentMeetingSlots([{ day_type: 'A', period_number: 3 }, { day_type: 'A', period_number: 4 }, { day_type: 'B', period_number: 9 }])],
  [`private.assert_enrollment_term_allowed('${X3}', 'semester_2')`, (ctx) => assertEnrollmentTermAllowed(ctx, X3, 'semester_2')],
  [`private.assert_enrollment_term_allowed('${X5}', 'semester_1')`, (ctx) => assertEnrollmentTermAllowed(ctx, X5, 'semester_1')],
  [`private.assert_enrollment_term_allowed('${X1}', null)`, (ctx) => assertEnrollmentTermAllowed(ctx, X1, null)],
  [`private.assert_enrollment_term_allowed('d0000000-0000-4000-8000-0000000000ff', 'full_year')`, (ctx) => assertEnrollmentTermAllowed(ctx, 'd0000000-0000-4000-8000-0000000000ff', 'full_year')],
  [`private.assert_enrollment_schedule_allowed('${X4}', 'full_year', '[{"day_type":"A","period_number":3}]')`,
    (ctx) => assertEnrollmentScheduleAllowed(ctx, X4, 'full_year', [{ day_type: 'A', period_number: 3 }])],
  [`private.assert_enrollment_schedule_allowed('${X3}', 'full_year', '[{"day_type":"A","period_number":2},{"day_type":"B","period_number":2}]')`,
    (ctx) => assertEnrollmentScheduleAllowed(ctx, X3, 'full_year', [{ day_type: 'A', period_number: 2 }, { day_type: 'B', period_number: 2 }])],
  [`private.assert_enrollment_schedule_allowed('${X3}', 'full_year', '[{"day_type":"A","period_number":2},{"day_type":"B","period_number":3}]')`,
    (ctx) => assertEnrollmentScheduleAllowed(ctx, X3, 'full_year', [{ day_type: 'A', period_number: 2 }, { day_type: 'B', period_number: 3 }])],
  [`private.assert_enrollment_schedule_allowed('${X3}', null, '[{"day_type":"A","period_number":2}]')`,
    (ctx) => assertEnrollmentScheduleAllowed(ctx, X3, null, [{ day_type: 'A', period_number: 2 }])],
  [`private.assert_enrollment_schedule_allowed('${X1}', null, '[{"day_type":"A","period_number":1},{"day_type":"B","period_number":1}]')`,
    (ctx) => assertEnrollmentScheduleAllowed(ctx, X1, null, [A1, B1])],
  [`private.assert_no_schedule_conflict('${U1}', '${X1}', 'full_year', null, false, null)`,
    (ctx) => assertNoScheduleConflict(ctx, U1, X1, 'full_year', null, false, null)],
  [`private.assert_no_schedule_conflict('${U1}', '${X1}', 'full_year', '${E1}', false, null)`,
    (ctx) => assertNoScheduleConflict(ctx, U1, X1, 'full_year', E1, false, null)],
  [`private.assert_no_schedule_conflict('${U1}', '${X1}', 'full_year', '${E1}', true, '[{"day_type":"A","period_number":1}]')`,
    (ctx) => assertNoScheduleConflict(ctx, U1, X1, 'full_year', E1, true, [A1])],
]

const STEPS: Step[] = [
  // ---------------------------------------------------------------- course names and aliases
  {
    label: 'insert a course name (normalized, logged)', as: null,
    pg: `insert into public.course_names (id, name, normalized_name, source) values ('${C1}', '  Robotics   lab ', 'x', 'admin')`,
    port: (ctx) => { insertCourseName(ctx, { id: C1, name: '  Robotics   lab ', normalized_name: 'x', source: 'admin' }) },
  },
  {
    label: 'too short after normalization', as: U1,
    pg: `insert into public.course_names (name, normalized_name, source) values ('  a ', 'a', 'user')`,
    port: (ctx) => { insertCourseName(ctx, { name: '  a ', source: 'user' }) },
  },
  {
    label: 'duplicate normalized name', as: U1,
    pg: `insert into public.course_names (name, normalized_name, source) values ('ROBOTICS   LAB', 'robotics lab', 'user')`,
    port: (ctx) => { insertCourseName(ctx, { name: 'ROBOTICS   LAB', source: 'user' }) },
  },
  {
    label: 'invalid source', as: U1,
    pg: `insert into public.course_names (name, normalized_name, source) values ('Valid Name', 'valid name', 'somewhere')`,
    port: (ctx) => { insertCourseName(ctx, { name: 'Valid Name', source: 'somewhere' }) },
  },
  {
    label: 'semester and flexible courses', as: ADMIN,
    pg: `insert into public.course_names (id, name, normalized_name, source, term_policy, created_by)
         values ('${C2}', 'Half Course', 'half course', 'admin', 'semester', '${ADMIN}'), ('${C3}', 'Probe Gym', 'probe gym', 'admin', 'flexible_attendance', '${ADMIN}')`,
    port: (ctx) => {
      insertCourseName(ctx, { id: C2, name: 'Half Course', source: 'admin', term_policy: 'semester', created_by: ADMIN })
      insertCourseName(ctx, { id: C3, name: 'Probe Gym', source: 'admin', term_policy: 'flexible_attendance', created_by: ADMIN })
    },
  },
  {
    label: 'insert an alias (normalized)', as: ADMIN,
    pg: `insert into public.course_name_aliases (id, course_name_id, alias, normalized_alias, created_by) values ('${ALIAS}', '${C1}', '  Robo   lab ', 'x', '${ADMIN}')`,
    port: (ctx) => { insertCourseNameAlias(ctx, { id: ALIAS, course_name_id: C1, alias: '  Robo   lab ', created_by: ADMIN }) },
  },
  {
    label: 'alias equal to its own course name', as: ADMIN,
    pg: `insert into public.course_name_aliases (course_name_id, alias, normalized_alias) values ('${C1}', 'robotics LAB', 'x')`,
    port: (ctx) => { insertCourseNameAlias(ctx, { course_name_id: C1, alias: 'robotics LAB' }) },
  },
  {
    label: 'alias equal to another course name', as: ADMIN,
    pg: `insert into public.course_name_aliases (course_name_id, alias, normalized_alias) values ('${C2}', 'Robotics Lab', 'x')`,
    port: (ctx) => { insertCourseNameAlias(ctx, { course_name_id: C2, alias: 'Robotics Lab' }) },
  },
  {
    label: 'blank alias', as: ADMIN,
    pg: `insert into public.course_name_aliases (course_name_id, alias, normalized_alias) values ('${C2}', '   ', 'x')`,
    port: (ctx) => { insertCourseNameAlias(ctx, { course_name_id: C2, alias: '   ' }) },
  },
  {
    label: 'duplicate alias', as: ADMIN,
    pg: `insert into public.course_name_aliases (course_name_id, alias, normalized_alias) values ('${C2}', 'robo LAB', 'x')`,
    port: (ctx) => { insertCourseNameAlias(ctx, { course_name_id: C2, alias: 'robo LAB' }) },
  },
  {
    label: 'course name equal to another course alias', as: ADMIN,
    pg: `insert into public.course_names (name, normalized_name, source) values ('Robo Lab', 'robo lab', 'admin')`,
    port: (ctx) => { insertCourseName(ctx, { name: 'Robo Lab', source: 'admin' }) },
  },
  {
    label: 'upsert on the normalized name keeps the existing row', as: U1,
    pg: `insert into public.course_names (name, normalized_name, status, source, created_by) values ('robotics  LAB', 'robotics lab', 'active', 'user', '${U1}')
         on conflict (normalized_name) do update set name = public.course_names.name`,
    port: (ctx) => { insertCourseName(ctx, { name: 'robotics  LAB', status: 'active', source: 'user', created_by: U1 }, { onConflictNormalizedName: (existing) => ({ name: existing.name }) }) },
  },
  // ---------------------------------------------------------------- classes and default slots
  {
    label: 'class with teacher normalization and slots', as: ADMIN,
    pg: `insert into public.classes (id, course_name_id, teacher_last_name, normalized_teacher_last_name, default_academic_term, created_by)
           values ('${X1}', '${C1}', 'Ada   Lovelace', 'x', 'full_year', '${ADMIN}');
         insert into public.class_meeting_slots (class_id, day_type, period_number) values ('${X1}', 'A', 1), ('${X1}', 'B', 1)`,
    port: (ctx) => {
      insertClass(ctx, { id: X1, course_name_id: C1, teacher_last_name: 'Ada   Lovelace', normalized_teacher_last_name: 'x', default_academic_term: 'full_year', created_by: ADMIN })
      insertClassMeetingSlots(ctx, X1, [slot('A1'), slot('B1')])
    },
  },
  {
    label: 'an active class needs slots at commit', as: U1,
    pg: `insert into public.classes (id, course_name_id, teacher_last_name, normalized_teacher_last_name, created_by) values ('${X2}', '${C1}', 'Nobody', 'x', '${U1}')`,
    port: (ctx) => { insertClass(ctx, { id: X2, course_name_id: C1, teacher_last_name: 'Nobody', created_by: U1 }) },
  },
  {
    label: 'a semester course needs a semester section', as: ADMIN,
    pg: `insert into public.classes (course_name_id, teacher_last_name, normalized_teacher_last_name, default_academic_term) values ('${C2}', 'Poe', 'x', 'full_year')`,
    port: (ctx) => { insertClass(ctx, { course_name_id: C2, teacher_last_name: 'Poe', default_academic_term: 'full_year' }) },
  },
  {
    label: 'a full-year course needs a full-year section', as: ADMIN,
    pg: `insert into public.classes (course_name_id, teacher_last_name, normalized_teacher_last_name, default_academic_term) values ('${C1}', 'Poe', 'x', 'semester_2')`,
    port: (ctx) => { insertClass(ctx, { course_name_id: C1, teacher_last_name: 'Poe', default_academic_term: 'semester_2' }) },
  },
  {
    label: 'an invalid teacher', as: ADMIN,
    pg: `insert into public.classes (course_name_id, teacher_last_name, normalized_teacher_last_name) values ('${C1}', 'Dr. Who', 'x')`,
    port: (ctx) => { insertClass(ctx, { course_name_id: C1, teacher_last_name: 'Dr. Who' }) },
  },
  {
    label: 'more sections', as: ADMIN,
    pg: `insert into public.classes (id, course_name_id, teacher_last_name, normalized_teacher_last_name, default_academic_term, created_by) values
           ('${X3}', '${C2}', 'Poe', 'x', 'semester_1', '${ADMIN}'),
           ('${X4}', '${C3}', 'Coach', 'x', 'semester_1', '${ADMIN}'),
           ('${X5}', '${C1}', 'Other', 'x', 'full_year', '${ADMIN}');
         insert into public.class_meeting_slots (class_id, day_type, period_number) values
           ('${X3}', 'A', 2), ('${X4}', 'A', 3), ('${X4}', 'B', 3), ('${X5}', 'A', 3)`,
    port: (ctx) => {
      insertClass(ctx, { id: X3, course_name_id: C2, teacher_last_name: 'Poe', default_academic_term: 'semester_1', created_by: ADMIN })
      insertClass(ctx, { id: X4, course_name_id: C3, teacher_last_name: 'Coach', default_academic_term: 'semester_1', created_by: ADMIN })
      insertClass(ctx, { id: X5, course_name_id: C1, teacher_last_name: 'Other', default_academic_term: 'full_year', created_by: ADMIN })
      insertClassMeetingSlot(ctx, X3, slot('A2'))
      insertClassMeetingSlots(ctx, X4, [slot('A3'), slot('B3')])
      insertClassMeetingSlot(ctx, X5, slot('A3'))
    },
  },
  {
    label: 'duplicate class slot', as: ADMIN,
    pg: `insert into public.class_meeting_slots (class_id, day_type, period_number) values ('${X5}', 'A', 3)`,
    port: (ctx) => { insertClassMeetingSlot(ctx, X5, slot('A3')) },
  },
  // ---------------------------------------------------------------- enrollments
  {
    label: 'join a class (default slots copied)', as: U1,
    pg: `insert into public.class_enrollments (id, student_id, class_id, academic_term) values ('${E1}', '${U1}', '${X1}', 'full_year')`,
    port: (ctx) => { insertEnrollment(ctx, { id: E1, student_id: U1, class_id: X1, academic_term: 'full_year' }) },
  },
  {
    label: 'a semester section keeps its own term', as: U1,
    pg: `insert into public.class_enrollments (id, student_id, class_id, academic_term) values ('${E2}', '${U1}', '${X3}', 'semester_2')`,
    port: (ctx) => { insertEnrollment(ctx, { id: E2, student_id: U1, class_id: X3, academic_term: 'semester_2' }) },
  },
  {
    label: 'join the semester section', as: U1,
    pg: `insert into public.class_enrollments (id, student_id, class_id, academic_term) values ('${E2}', '${U1}', '${X3}', 'semester_1')`,
    port: (ctx) => { insertEnrollment(ctx, { id: E2, student_id: U1, class_id: X3, academic_term: 'semester_1' }) },
  },
  {
    label: 'unknown class', as: U1,
    pg: `insert into public.class_enrollments (student_id, class_id) values ('${U1}', 'd0000000-0000-4000-8000-0000000000ff')`,
    port: (ctx) => { insertEnrollment(ctx, { student_id: U1, class_id: 'd0000000-0000-4000-8000-0000000000ff' }) },
  },
  {
    label: 'duplicate membership', as: U1,
    pg: `insert into public.class_enrollments (student_id, class_id) values ('${U1}', '${X1}')`,
    port: (ctx) => { insertEnrollment(ctx, { student_id: U1, class_id: X1 }) },
  },
  {
    label: 'a flexible enrollment narrowed to one day in the same transaction', as: U2,
    pg: `insert into public.class_enrollments (id, student_id, class_id, academic_term) values ('${E3}', '${U2}', '${X4}', 'full_year');
         delete from public.class_enrollment_meeting_slots where enrollment_id = '${E3}' and day_type = 'B'`,
    port: (ctx) => {
      insertEnrollment(ctx, { id: E3, student_id: U2, class_id: X4, academic_term: 'full_year' })
      deleteEnrollmentMeetingSlots(ctx, E3, slot('B3'))
    },
  },
  {
    label: 'a conflicting enrollment fails at commit', as: U2,
    pg: `insert into public.class_enrollments (id, student_id, class_id) values ('${E5}', '${U2}', '${X5}')`,
    port: (ctx) => { insertEnrollment(ctx, { id: E5, student_id: U2, class_id: X5 }) },
  },
  {
    label: 'a class slot added to a fixed class reaches active enrollments (and conflicts)', as: ADMIN,
    pg: `insert into public.class_meeting_slots (class_id, day_type, period_number) values ('${X1}', 'A', 2)`,
    port: (ctx) => { insertClassMeetingSlot(ctx, X1, slot('A2')) },
  },
  {
    label: 'a class slot added to a fixed class reaches active enrollments', as: ADMIN,
    pg: `insert into public.class_meeting_slots (class_id, day_type, period_number) values ('${X1}', 'B', 2)`,
    port: (ctx) => { insertClassMeetingSlot(ctx, X1, slot('B2')) },
  },
  {
    label: 'a flexible class slot is not mirrored', as: ADMIN,
    pg: `insert into public.class_meeting_slots (class_id, day_type, period_number) values ('${X4}', 'A', 9)`,
    port: (ctx) => { insertClassMeetingSlot(ctx, X4, slot('A9')) },
  },
  {
    label: 'a removed class slot leaves active enrollments', as: ADMIN,
    pg: `delete from public.class_meeting_slots where class_id = '${X1}' and day_type = 'B' and period_number = 2`,
    port: (ctx) => { deleteClassMeetingSlot(ctx, slotIdOf(ctx, X1, 'B2')) },
  },
  {
    label: 'an active class cannot lose all slots', as: ADMIN,
    pg: `delete from public.class_meeting_slots where class_id = '${X3}'`,
    port: (ctx) => { deleteClassMeetingSlotsForClass(ctx, X3) },
  },
  {
    label: 'only administrators change a section term', as: U1,
    pg: `update public.classes set default_academic_term = 'semester_1' where id = '${X1}'`,
    port: (ctx) => { updateClass(ctx, X1, { default_academic_term: 'semester_1' }) },
  },
  {
    label: 'an administrator term change still follows the policy', as: ADMIN,
    pg: `update public.classes set default_academic_term = 'semester_1' where id = '${X1}'`,
    port: (ctx) => { updateClass(ctx, X1, { default_academic_term: 'semester_1' }) },
  },
  {
    label: 'an invalid teacher on update', as: ADMIN,
    pg: `update public.classes set teacher_last_name = 'Mr. Poe' where id = '${X3}'`,
    port: (ctx) => { updateClass(ctx, X3, { teacher_last_name: 'Mr. Poe' }) },
  },
  {
    label: 'moving a section to Study Hall forces N/A', as: ADMIN,
    pg: `update public.classes set course_name_id = ${STUDY_HALL}, teacher_last_name = 'Advisor' where id = '${X3}'`,
    port: (ctx) => { updateClass(ctx, X3, { course_name_id: (getCourseNameByNormalizedName(ctx, 'study hall - nash') as { id: string }).id, teacher_last_name: 'Advisor' }) },
  },
  {
    label: 'an unchanged update logs nothing', as: ADMIN,
    pg: `update public.classes set teacher_last_name = 'Other', is_double_period = false where id = '${X5}'`,
    port: (ctx) => { updateClass(ctx, X5, { teacher_last_name: 'Other', is_double_period: false }) },
  },
  {
    label: 'merging and archiving sections', as: ADMIN,
    pg: `update public.classes set status = 'merged' where id = '${X4}'; update public.classes set status = 'archived', is_double_period = true where id = '${X5}'`,
    port: (ctx) => {
      updateClass(ctx, X4, { status: 'merged' })
      updateClass(ctx, X5, { status: 'archived', is_double_period: true })
    },
  },
  {
    label: 'the student leaves', as: U1,
    pg: `update public.class_enrollments set active = false where id = '${E1}'`,
    port: (ctx) => { updateEnrollment(ctx, E1, { active: false }) },
  },
  {
    label: 'an administrator re-adds and removes', as: ADMIN,
    pg: `update public.class_enrollments set active = true where id = '${E1}'; update public.class_enrollments set active = false where id = '${E2}'`,
    port: (ctx) => {
      updateEnrollment(ctx, E1, { active: true })
      updateEnrollment(ctx, E2, { active: false })
    },
  },
  // ---------------------------------------------------------------- helper functions, compared by value
  {
    label: 'current_schedule_log_snapshot', as: ADMIN, query: true,
    pg: `select private.current_schedule_log_snapshot('${U1}') as value`,
    port: (ctx) => currentScheduleLogSnapshot(ctx, U1),
  },
  {
    label: 'has_active_enrollment / is_enrolled_in_class', as: ADMIN, query: true,
    pg: `select jsonb_build_array(private.has_active_enrollment('${U1}'), private.has_active_enrollment('${ADMIN}'),
           private.is_enrolled_in_class('${U1}', '${X1}'), private.is_enrolled_in_class('${U1}', '${X3}'), private.is_enrolled_in_class('${U2}', '${X4}')) as value`,
    port: (ctx) => [hasActiveEnrollment(ctx, U1), hasActiveEnrollment(ctx, ADMIN), isEnrolledInClass(ctx, U1, X1), isEnrolledInClass(ctx, U1, X3), isEnrolledInClass(ctx, U2, X4)],
  },
  {
    label: 'class_slots_json / enrollment_slots_json', as: ADMIN, query: true,
    pg: `select jsonb_build_array(private.class_slots_json('${X4}'), private.enrollment_slots_json('${E3}'), private.class_slots_json(null)) as value`,
    port: (ctx) => [classSlotsJson(ctx, X4), enrollmentSlotsJson(ctx, E3), classSlotsJson(ctx, null)],
  },
  {
    label: 'course classification', as: ADMIN, query: true,
    pg: `select jsonb_build_array(private.is_lunch_course('lunch - nash'), private.is_lunch_course('gym'), private.is_lunch_course(null),
           private.is_term_flexible_course('gym'), private.is_term_flexible_course('probe gym'), private.is_term_flexible_course('lunch - nash'),
           coalesce(private.special_course_teacher_not_applicable((select id from public.course_names where normalized_name = 'lunch - nai')), false),
           coalesce(private.special_course_teacher_not_applicable((select id from public.course_names where normalized_name = 'study hall')), false),
           coalesce(private.special_course_teacher_not_applicable((select id from public.course_names where normalized_name = 'academic physics')), false),
           coalesce(private.special_course_teacher_not_applicable('${C3}'), false),
           coalesce(private.special_course_teacher_not_applicable('c0000000-0000-4000-8000-0000000000ff'), false)) as value`,
    port: (ctx) => {
      const id = (name: string) => (getCourseNameByNormalizedName(ctx, name) as { id: string }).id
      return [isLunchCourse(ctx, 'lunch - nash'), isLunchCourse(ctx, 'gym'), isLunchCourse(ctx, null),
        isTermFlexibleCourse(ctx, 'gym'), isTermFlexibleCourse(ctx, 'probe gym'), isTermFlexibleCourse(ctx, 'lunch - nash'),
        specialCourseTeacherNotApplicable(ctx, id('lunch - nai')), specialCourseTeacherNotApplicable(ctx, id('study hall')),
        specialCourseTeacherNotApplicable(ctx, id('academic physics')), specialCourseTeacherNotApplicable(ctx, C3),
        specialCourseTeacherNotApplicable(ctx, 'c0000000-0000-4000-8000-0000000000ff')]
    },
  },
  {
    label: 'terms_overlap', as: ADMIN, query: true,
    pg: `select jsonb_agg(private.terms_overlap(l.term, r.term) order by l.n, r.n) as value
         from (values (1, 'full_year'::public.academic_term), (2, 'semester_1'), (3, 'semester_2'), (4, null)) l(n, term)
         cross join (values (1, 'full_year'::public.academic_term), (2, 'semester_1'), (3, 'semester_2'), (4, null)) r(n, term)`,
    port: () => {
      const terms = ['full_year', 'semester_1', 'semester_2', null] as const
      return terms.flatMap((left) => terms.map((right) => termsOverlap(left, right)))
    },
  },
  {
    label: 'meeting_slots_equal / meeting_periods_equal', as: ADMIN, query: true,
    pg: `select jsonb_agg(jsonb_build_array(private.meeting_slots_equal(l, r), private.meeting_periods_equal(l, r)) order by n) as value
         from (values ${SLOT_PAIRS.map(([left, right], index) => `(${index}, ${left === null ? 'null' : `'${JSON.stringify(left)}'`}::jsonb, ${right === null ? 'null' : `'${JSON.stringify(right)}'`}::jsonb)`).join(', ')}) x(n, l, r)`,
    port: () => SLOT_PAIRS.map(([left, right]) => [meetingSlotsEqual(left, right), meetingPeriodsEqual(left, right)]),
  },
  ...ASSERTIONS.map(([sql, run]): Step => ({
    label: sql, as: ADMIN, query: true,
    // A void result casts to ''; concatenating forces the call to run.
    pg: `select (${sql})::text || 'passed' as value`,
    port: (ctx) => {
      run(ctx)
      return 'passed'
    },
  })),
  // ---------------------------------------------------------------- bulk writes
  {
    label: 'a changed class slot is a removal plus an addition for fixed enrollments', as: ADMIN,
    pg: `update public.class_meeting_slots set period_number = 4 where class_id = '${X1}' and day_type = 'A' and period_number = 1`,
    port: (ctx) => { updateClassMeetingSlot(ctx, slotIdOf(ctx, X1, 'A1'), { period_number: 4 }) },
  },
  {
    label: 'deactivate every enrollment of a student, then re-add one', as: ADMIN,
    pg: `update public.class_enrollments set active = false where student_id = '${U1}' and active;
         update public.class_enrollments set active = true where id = '${E1}'`,
    port: (ctx) => {
      deactivateActiveEnrollmentsForStudent(ctx, U1)
      updateEnrollment(ctx, E1, { active: true })
    },
  },
  {
    label: 'deactivate a roster, then re-add one', as: ADMIN,
    pg: `update public.class_enrollments set active = false where class_id = '${X1}' and active;
         update public.class_enrollments set active = true where id = '${E1}'`,
    port: (ctx) => {
      deactivateActiveEnrollmentsForClass(ctx, X1)
      updateEnrollment(ctx, E1, { active: true })
    },
  },
  {
    label: 'rename an alias', as: ADMIN,
    pg: `update public.course_name_aliases set alias = '  Robo   Lab  Two ' where id = '${ALIAS}'`,
    port: (ctx) => { updateCourseNameAlias(ctx, ALIAS, { alias: '  Robo   Lab  Two ' }) },
  },
  {
    label: 'an alias renamed to a live course name', as: ADMIN,
    pg: `update public.course_name_aliases set alias = 'probe GYM' where id = '${ALIAS}'`,
    port: (ctx) => { updateCourseNameAlias(ctx, ALIAS, { alias: 'probe GYM' }) },
  },
  {
    label: 'an alias usage update leaves the alias alone', as: ADMIN,
    pg: `update public.course_name_aliases set learned_count = learned_count + 1, source = 'import_correction' where id = '${ALIAS}'`,
    port: (ctx) => { updateCourseNameAlias(ctx, ALIAS, { learned_count: 2, source: 'import_correction' }) },
  },
  {
    label: 'retargeting onto an existing membership', as: ADMIN,
    pg: `update public.class_enrollments set class_id = '${X1}' where id = '${E2}'`,
    port: (ctx) => { updateEnrollment(ctx, E2, { class_id: X1 }) },
  },
  {
    label: 'retargeting an active enrollment onto an archived section fails at commit', as: ADMIN,
    pg: `update public.class_enrollments set class_id = '${X5}' where id = '${E1}'`,
    port: (ctx) => { updateEnrollment(ctx, E1, { class_id: X5 }) },
  },
  // ---------------------------------------------------------------- course name updates and deletes
  {
    label: 'a policy change may not strand full-year sections', as: ADMIN,
    pg: `update public.course_names set term_policy = 'semester' where id = '${C1}'`,
    port: (ctx) => { updateCourseName(ctx, C1, { term_policy: 'semester' }) },
  },
  {
    label: 'rename, then disable', as: ADMIN,
    pg: `update public.course_names set term_policy = 'full_year' where id = '${C2}';
         update public.course_names set name = '  half   course  renamed' where id = '${C2}';
         update public.course_names set status = 'disabled' where id = '${C2}'`,
    port: (ctx) => {
      updateCourseName(ctx, C2, { term_policy: 'full_year' })
      updateCourseName(ctx, C2, { name: '  half   course  renamed' })
      updateCourseName(ctx, C2, { status: 'disabled' })
    },
  },
  {
    label: 'a course with sections cannot be deleted', as: ADMIN,
    pg: `delete from public.course_names where id = '${C1}'`,
    port: (ctx) => { deleteCourseName(ctx, C1) },
  },
  {
    label: 'moving aliases to another course', as: ADMIN,
    pg: `update public.course_name_aliases set course_name_id = '${C3}', updated_at = now() where course_name_id = '${C1}'`,
    port: (ctx) => { reassignCourseNameAliases(ctx, C1, C3) },
  },
  {
    label: 'moving sections to another course, then deleting the emptied course', as: ADMIN,
    pg: `update public.classes set course_name_id = '${C3}' where course_name_id = '${C1}';
         delete from public.course_names where id = '${C1}'`,
    port: (ctx) => {
      reassignClassesToCourseName(ctx, C1, C3)
      deleteCourseName(ctx, C1)
    },
  },
  {
    label: 'delete a course without sections', as: ADMIN,
    pg: `insert into public.course_names (id, name, normalized_name, source) values ('${C9}', 'Gone Soon', 'gone soon', 'admin');
         delete from public.course_names where id = '${C9}'`,
    port: (ctx) => {
      insertCourseName(ctx, { id: C9, name: 'Gone Soon', source: 'admin' })
      deleteCourseName(ctx, C9)
    },
  },
  // ---------------------------------------------------------------- schedule history
  {
    label: 'schedule history events', as: U1,
    pg: `insert into public.schedule_change_history (student_id, action, new_value, changed_by) values ('${U1}', 'class_added', '{"class_id": "${X1}"}', '${U1}');
         insert into public.schedule_change_history (student_id, action, new_value, changed_by) values ('${U1}', 'class_added', '{"class_id": "${X3}"}', '${U1}');
         insert into public.schedule_change_history (student_id, action, previous_value, changed_by) values ('${U1}', 'class_removed', '{"class_id": "${X3}"}', '${U1}');
         insert into public.schedule_change_history (student_id, action, previous_value, new_value, changed_by) values ('${U1}', 'class_replaced', '{"class_id": "${X3}"}', '{"class_id": "${X1}", "url": "x"}', '${U1}');
         insert into public.schedule_change_history (student_id, action, previous_value, changed_by) values ('${U1}', 'term_changed', '{"class_id": "${X3}", "academic_term": "semester_1"}', '${U1}');
         insert into public.schedule_change_history (student_id, action, previous_value, new_value, changed_by) values ('${U1}', 'meeting_slots_changed', '{"class_id": 5}', '[1]', '${U1}');
         insert into public.schedule_change_history (student_id, action, new_value, changed_by) values ('${U2}', 'admin_schedule_change', '{"class_id": null}', '${ADMIN}')`,
    port: (ctx) => {
      insertScheduleChangeHistory(ctx, { student_id: U1, action: 'class_added', new_value: { class_id: X1 }, changed_by: U1 })
      insertScheduleChangeHistory(ctx, { student_id: U1, action: 'class_added', new_value: { class_id: X3 }, changed_by: U1 })
      insertScheduleChangeHistory(ctx, { student_id: U1, action: 'class_removed', previous_value: { class_id: X3 }, changed_by: U1 })
      insertScheduleChangeHistory(ctx, { student_id: U1, action: 'class_replaced', previous_value: { class_id: X3 }, new_value: { class_id: X1, url: 'x' }, changed_by: U1 })
      insertScheduleChangeHistory(ctx, { student_id: U1, action: 'term_changed', previous_value: { class_id: X3, academic_term: 'semester_1' }, changed_by: U1 })
      insertScheduleChangeHistory(ctx, { student_id: U1, action: 'meeting_slots_changed', previous_value: { class_id: 5 }, new_value: [1], changed_by: U1 })
      insertScheduleChangeHistory(ctx, { student_id: U2, action: 'admin_schedule_change', new_value: { class_id: null }, changed_by: ADMIN })
    },
  },
  // ---------------------------------------------------------------- deletes and their cascades
  {
    label: 'deleting an enrollment logs the class default slots', as: ADMIN,
    pg: `delete from public.class_enrollments where id = '${E3}'`,
    port: (ctx) => { deleteEnrollment(ctx, E3) },
  },
  {
    label: 'a second student joins the Study Hall section', as: U2,
    pg: `insert into public.class_enrollments (id, student_id, class_id, academic_term) values ('${E7}', '${U2}', '${X3}', 'full_year')`,
    port: (ctx) => { insertEnrollment(ctx, { id: E7, student_id: U2, class_id: X3, academic_term: 'full_year' }) },
  },
  {
    label: 'deleting a class cascades to its enrollments', as: ADMIN,
    pg: `delete from public.classes where id = '${X1}'`,
    port: (ctx) => { deleteClass(ctx, X1) },
  },
  {
    label: 'deleting an account cascades to its enrollments', as: null,
    pg: `delete from auth.users where id = '${U2}'`,
    port: (ctx) => { deleteEnrollmentsForStudent(ctx, U2, () => { ctx.db.run('DELETE FROM auth_users WHERE id = ?', U2) }) },
  },
  {
    label: 'deleting a roster and an alias', as: ADMIN,
    pg: `delete from public.class_enrollments where class_id = '${X3}'; delete from public.course_name_aliases where id = '${ALIAS}'`,
    port: (ctx) => {
      deleteEnrollmentsForClass(ctx, X3)
      deleteCourseNameAlias(ctx, ALIAS)
    },
  },
]

const SNAPSHOTS: { label: string; pg: string; sqlite: string }[] = [
  {
    label: 'course names',
    pg: `select id::text, name, normalized_name, status::text, source, created_by::text, term_policy::text from public.course_names where id::text like 'c0000000-%' order by id`,
    sqlite: `select id, name, normalized_name, status, source, created_by, term_policy from course_names where id like 'c0000000-%' order by id`,
  },
  {
    label: 'aliases',
    pg: `select course_name_id::text, alias, normalized_alias, source, created_by::text, learned_count from public.course_name_aliases order by normalized_alias`,
    sqlite: `select course_name_id, alias, normalized_alias, source, created_by, learned_count from course_name_aliases order by normalized_alias`,
  },
  {
    label: 'classes',
    pg: `select c.id::text, cn.normalized_name, c.teacher_last_name, c.normalized_teacher_last_name, c.default_academic_term::text, c.is_double_period::int as is_double_period,
           c.status::text, c.created_by::text from public.classes c join public.course_names cn on cn.id = c.course_name_id order by c.id`,
    sqlite: `select c.id, cn.normalized_name, c.teacher_last_name, c.normalized_teacher_last_name, c.default_academic_term, c.is_double_period,
           c.status, c.created_by from classes c join course_names cn on cn.id = c.course_name_id order by c.id`,
  },
  {
    label: 'class slots',
    pg: `select class_id::text, day_type::text, period_number from public.class_meeting_slots order by class_id, day_type, period_number`,
    sqlite: `select class_id, day_type, period_number from class_meeting_slots order by class_id, day_type, period_number`,
  },
  {
    label: 'enrollments',
    pg: `select id::text, student_id::text, class_id::text, academic_term::text, active::int as active from public.class_enrollments order by id`,
    sqlite: `select id, student_id, class_id, academic_term, active from class_enrollments order by id`,
  },
  {
    label: 'enrollment slots',
    pg: `select enrollment_id::text, day_type::text, period_number from public.class_enrollment_meeting_slots order by enrollment_id, day_type, period_number`,
    sqlite: `select enrollment_id, day_type, period_number from class_enrollment_meeting_slots order by enrollment_id, day_type, period_number`,
  },
  {
    label: 'history',
    pg: `select student_id::text, action::text, previous_value::text, new_value::text, changed_by::text from public.schedule_change_history order by created_at, action::text, student_id, coalesce(new_value ->> 'class_id', previous_value ->> 'class_id')`,
    sqlite: `select student_id, "action", previous_value, new_value, changed_by from schedule_change_history order by created_at, "action", student_id, coalesce(new_value ->> 'class_id', previous_value ->> 'class_id')`,
  },
  {
    label: 'events',
    pg: `select event_type, log_category, actor_user_id::text, actor_name, subject_user_id::text, subject_name, target_type, target_id, result, metadata::text
         from public.event_logs where event_type not in ('redundant_logs_pruned', 'account_created')
         order by created_at, event_type, target_id, coalesce(metadata ->> 'enrollment_id', ''), coalesce(metadata ->> 'new_status', '')`,
    sqlite: `select event_type, log_category, actor_user_id, actor_name, subject_user_id, subject_name, target_type, target_id, result, metadata
         from event_logs where event_type not in ('redundant_logs_pruned', 'account_created')
         order by created_at, event_type, target_id, coalesce(metadata ->> 'enrollment_id', ''), coalesce(metadata ->> 'new_status', '')`,
  },
]

const IDENTIFIER = /^[a-z][a-z0-9_]*$/

function describeFailure(code: string, message: string): string {
  return IDENTIFIER.test(message) ? `${code} ${message}` : code
}

/**
 * JSON text columns compare by value (jsonb reorders keys and changes
 * spacing), and the seeded catalogue id, which differs per backend, is
 * replaced by a label.
 */
function comparable(rows: Record<string, unknown>[], seededStudyHallId: string): unknown[] {
  const relabel = (value: unknown): unknown => {
    if (value === seededStudyHallId) return '<study hall - nash>'
    if (Array.isArray(value)) return value.map(relabel)
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, relabel(item)]))
    return typeof value === 'boolean' ? Number(value) : value
  }
  return rows.map((row) => relabel(Object.fromEntries(Object.entries(row).map(([key, value]) => {
    if (typeof value === 'string' && /^[[{]/.test(value)) {
      try {
        return [key, JSON.parse(value)]
      } catch {
        return [key, value]
      }
    }
    return [key, value]
  }))))
}

/** JSON with sorted keys, so values compare independently of key order. */
function canonicalJson(value: unknown): string {
  const sort = (item: unknown): unknown => {
    if (Array.isArray(item)) return item.map(sort)
    if (item && typeof item === 'object') return Object.fromEntries(Object.keys(item).sort().map((key) => [key, sort((item as Record<string, unknown>)[key])]))
    return item
  }
  return JSON.stringify(sort(value))
}

class PortSide {
  readonly db: NodeDb = openNodeDb()
  private readonly clock = createClock()

  constructor() {
    applyMigrations(this.db, migrations)
  }

  run(as: Caller, work: (ctx: Ctx) => unknown, query = false): string {
    try {
      const value = inTransaction({ db: this.db, clock: this.clock }, as === null ? { role: 'service', userId: null } : { role: 'authenticated', userId: as }, work)
      return query ? canonicalJson(value) : 'ok'
    } catch (error) {
      if (error instanceof ApiError) return describeFailure(error.code, error.message)
      throw error
    }
  }
}

async function oracleStep(oracle: Oracle, as: Caller, sql: string, query = false): Promise<string> {
  await oracle.pg.exec('begin')
  try {
    const claims = JSON.stringify(as ? { sub: as, role: 'authenticated' } : { role: 'service_role' })
    await oracle.pg.query(
      `select set_config('request.jwt.claim.sub', $1, true), set_config('request.jwt.claims', $2, true)`,
      [as ?? '', claims],
    )
    let outcome = 'ok'
    if (query) outcome = canonicalJson((await oracle.pg.query<{ value: unknown }>(sql)).rows[0]?.value ?? null)
    else await oracle.pg.exec(sql)
    await oracle.pg.exec('commit')
    return outcome
  } catch (error) {
    await oracle.pg.exec('rollback')
    const record = error as { code?: string; message?: string }
    return describeFailure(String(record.code), String(record.message))
  }
}

test.skipIf(process.env.ORACLE === '0')('table helpers reproduce the original triggers', async () => {
  const oracle = await Oracle.open()
  const port = new PortSide()
  try {
    const users = [[U1, 'Ada One'], [U2, 'Bob Two'], [ADMIN, 'Cy Admin']]
    for (const [id, name] of users) {
      await oracle.sql(`insert into auth.users (id, email, raw_user_meta_data) values ($1, $2, jsonb_build_object('full_name', $3::text))`, [id, `${id}@example.com`, name])
      port.run(null, (ctx) => { createAuthUser(ctx, { id, email: `${id}@example.com`, providerName: name, emailVerified: true }) })
    }
    await oracle.sql(`insert into private.user_roles (user_id, role) values ($1, 'administrator')`, [ADMIN])
    port.db.run(`INSERT INTO user_roles (user_id, role) VALUES (?, 'administrator')`, ADMIN)

    const outcomes: { oracle: string[]; port: string[] } = { oracle: [], port: [] }
    for (const step of STEPS) {
      outcomes.oracle.push(`${step.label}: ${await oracleStep(oracle, step.as, step.pg, step.query)}`)
      outcomes.port.push(`${step.label}: ${port.run(step.as, step.port, step.query)}`)
    }
    expect(outcomes.port).toEqual(outcomes.oracle)

    const oracleStudyHall = (await oracle.sql<{ id: string }>(`select id::text as id from public.course_names where normalized_name = 'study hall - nash'`))[0].id
    const portStudyHall = port.db.value<string>(`SELECT id FROM course_names WHERE normalized_name = 'study hall - nash'`) as string
    for (const snapshot of SNAPSHOTS) {
      const expected = comparable(await oracle.sql<Record<string, unknown>>(snapshot.pg), oracleStudyHall)
      const actual = comparable(port.db.all<Record<string, unknown>>(snapshot.sqlite), portStudyHall)
      expect(actual, snapshot.label).toEqual(expected)
    }
  } finally {
    port.db.close()
    await oracle.close()
  }
}, 120_000)

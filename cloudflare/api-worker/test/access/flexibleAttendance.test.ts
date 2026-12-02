import { expect } from 'vitest'
import { scenario, type TestUser } from '../support/scenario'
import { arrange, everyDay, fixtureId, setSuspended } from './fixtures'

/**
 * Rosters and classmates of flexible-attendance classes are per meeting: two
 * students are classmates only when they attend the same day and period in
 * overlapping terms. Ported from the roster parts of
 * supabase/tests/database/meeting_specific_flexible_attendance.test.sql.
 */

interface MemberRow {
  student_id: string
  full_name: string
  can_view_schedule: boolean
}

const OPEN_LAB_COURSE = fixtureId('a', 1)
const OPEN_LAB = fixtureId('c', 1)

scenario('flexible-attendance rosters and classmates require a shared meeting and term', async (backend) => {
  const fullYearA = await backend.user({ name: 'Avery Fullyear', grade: 11, privacy: 'school' })
  const fullYearB = await backend.user({ name: 'Blake Fullyear', grade: 11, privacy: 'school' })
  const semesterOne = await backend.user({ name: 'Casey Semesterone', grade: 11, privacy: 'private' })
  const semesterTwo = await backend.user({ name: 'Devon Semestertwo', grade: 11, privacy: 'classmates' })
  const suspended = await backend.user({ name: 'Emery Suspended', grade: 11, privacy: 'school' })
  const admin = await backend.user({ name: 'Flynn Admin', grade: 11, privacy: 'school', admin: true })
  const outsider = await backend.user({ name: 'Gray Outsider', grade: 11, privacy: 'school' })
  await arrange(backend, {
    courses: [{ id: OPEN_LAB_COURSE, name: 'Zeta Open Lab', termPolicy: 'flexible_attendance' }],
    classes: [{ id: OPEN_LAB, courseId: OPEN_LAB_COURSE, teacher: 'Fitz', term: 'semester_1', slots: everyDay(2) }],
    enrollments: [
      { id: fixtureId('e', 1), student: fullYearA, classId: OPEN_LAB, term: 'full_year', slots: [{ day: 'A', period: 2 }] },
      { id: fixtureId('e', 2), student: fullYearB, classId: OPEN_LAB, term: 'full_year', slots: [{ day: 'B', period: 2 }] },
      { id: fixtureId('e', 3), student: semesterOne, classId: OPEN_LAB, term: 'semester_1', slots: everyDay(2) },
      { id: fixtureId('e', 4), student: semesterTwo, classId: OPEN_LAB, term: 'semester_2', slots: everyDay(2) },
      { id: fixtureId('e', 5), student: suspended, classId: OPEN_LAB, term: 'semester_1', slots: everyDay(2) },
    ],
  })
  await setSuspended(backend, suspended, true)

  const roster = async (viewer: TestUser, day: 'A' | 'B', period: number) =>
    (await backend.as(viewer).rpc<MemberRow[]>('get_class_members', { p_class_id: OPEN_LAB, p_day_type: day, p_period_number: period })).map((row) => row.student_id)
  const classmates = async (viewer: TestUser) => (await backend.as(viewer).rpc<MemberRow[]>('get_classmates')).map((row) => row.student_id)

  // A flexible-attendance roster requires an explicit meeting.
  expect(await backend.as(fullYearA).rpcError('get_class_members', { p_class_id: OPEN_LAB })).toMatchObject({ code: '23514', message: 'meeting_context_required' })
  expect(await backend.as(fullYearA).rpcError('get_class_members', { p_class_id: OPEN_LAB, p_day_type: 'A' })).toMatchObject({ code: '23514', message: 'meeting_context_required' })
  expect(await backend.as(fullYearA).rpcError('get_class_members', { p_class_id: OPEN_LAB, p_period_number: 2 })).toMatchObject({ code: '23514', message: 'meeting_context_required' })
  expect(await backend.as(fullYearA).rpcError('get_class_members', { p_class_id: OPEN_LAB, p_day_type: 'A', p_period_number: 5 })).toMatchObject({ code: 'P0002', message: 'class_meeting_not_found' })
  expect((await backend.as(fullYearA).rpcError('get_class_members', { p_class_id: OPEN_LAB, p_day_type: 'A', p_period_number: 70000 })).code).toBe('22003')

  // The A roster has the A-only student and both semester students; the suspended member is hidden.
  // Attending the meeting reveals a private semester classmate.
  expect(await roster(fullYearA, 'A', 2)).toEqual([fullYearA.id, semesterOne.id, semesterTwo.id])
  // An A-only viewer gets no private or classmates-only bypass in the B roster.
  expect(await roster(fullYearA, 'B', 2)).toEqual([fullYearB.id])
  // A student outside the class sees school-visible members of the class's default term.
  expect(await roster(outsider, 'A', 2)).toEqual([fullYearA.id])
  // A semester student's roster only spans their own term.
  expect(await roster(semesterOne, 'B', 2)).toEqual([fullYearB.id, semesterOne.id])
  // An administrator sees every member of the meeting across terms, including suspended ones.
  expect(await roster(admin, 'B', 2)).toEqual([fullYearB.id, semesterOne.id, semesterTwo.id, suspended.id])

  // A-only and B-only students are not classmates; a full-year student overlaps both semesters.
  expect(await classmates(fullYearA)).toEqual([semesterOne.id, semesterTwo.id])
  // Semester 1 and Semester 2 students are not classmates.
  expect(await classmates(semesterOne)).toEqual([fullYearA.id, fullYearB.id])
  expect(await backend.as(semesterOne).rpcError('get_visible_schedule', { p_student_id: semesterTwo.id })).toMatchObject({ code: '42501', message: 'schedule_not_visible' })
  // A full-year student who shares the A meeting may see the classmates-only schedule.
  const schedule = await backend.as(fullYearA).rpc<Array<{ meeting_slots: unknown; course_term_policy: string; academic_term: string }>>('get_visible_schedule', { p_student_id: semesterTwo.id })
  expect(schedule).toEqual([expect.objectContaining({
    course_term_policy: 'flexible_attendance',
    academic_term: 'semester_2',
    meeting_slots: [{ day_type: 'A', period_number: 2 }, { day_type: 'B', period_number: 2 }],
  })])
  // A full-year B-only student shares the B meeting with the Semester 2 student, so the same holds.
  expect(await backend.as(fullYearB).rpc<unknown[]>('get_visible_schedule', { p_student_id: semesterTwo.id })).toHaveLength(1)
  // The directory uses the same meeting-aware relationship for names; shared classes are counted without it.
  const directory = await backend.as(semesterOne).rpc<Array<{ student_id: string; full_name: string; shared_class_count: number; can_view_schedule: boolean }>>('search_student_directory')
  expect(directory.find((row) => row.student_id === semesterTwo.id)).toMatchObject({ full_name: 'Devon', shared_class_count: 0, can_view_schedule: false })
  expect(directory.find((row) => row.student_id === fullYearB.id)).toMatchObject({ full_name: 'Blake Fullyear', shared_class_count: 1, can_view_schedule: true })
  expect(directory.find((row) => row.student_id === suspended.id)).toBeUndefined()
  const fromSemesterTwo = await backend.as(semesterTwo).rpc<Array<{ student_id: string; full_name: string }>>('search_student_access_directory')
  expect(fromSemesterTwo.find((row) => row.student_id === semesterOne.id)).toMatchObject({ full_name: 'Casey' })
})

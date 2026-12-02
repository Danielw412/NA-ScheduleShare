import { expect } from 'vitest'
import { scenario, type ScenarioBackend, type TestUser } from '../support/scenario'
import { arrange, fixtureId, fixtureSql, setDeleted, setPrivacy, setSuspended } from './fixtures'

/**
 * Who sees whose schedule, name, and roster membership. Ported from
 * supabase/tests/database/privacy.test.sql and class_roster_privacy.test.sql,
 * plus a full viewer x privacy matrix for every read function.
 */

interface NamedRow {
  student_id: string
  full_name: string
  can_view_schedule: boolean
}

interface DirectoryRow extends NamedRow {
  grade: number
  privacy_setting: string
  shared_class_count: number
}

interface ClassmateRow extends NamedRow {
  shared_course_names: string[]
}

const PHYSICS_COURSE = fixtureId('a', 1)
const ART_COURSE = fixtureId('a', 2)
const PAULA_COURSE = fixtureId('a', 3)
const CARL_COURSE = fixtureId('a', 4)
const SARA_COURSE = fixtureId('a', 5)
const PHYSICS = fixtureId('c', 1)
const ART = fixtureId('c', 2)
const PAULA_ELECTIVE = fixtureId('c', 3)
const CARL_ELECTIVE = fixtureId('c', 4)
const SARA_ELECTIVE = fixtureId('c', 5)

interface Cast {
  paula: TestUser
  carl: TestUser
  sara: TestUser
  kim: TestUser
  omar: TestUser
  gina: TestUser
  ada: TestUser
  uma: TestUser
}

/**
 * Owners Paula (private), Carl (classmates) and Sara (school) share Physics
 * with Kim and with Uma (suspended). Omar and Gina take Art only; every owner
 * granted Gina access. Ada is an administrator without a schedule.
 */
async function matrixCast(backend: ScenarioBackend): Promise<Cast> {
  const paula = await backend.user({ name: 'Paula Private', grade: 11, privacy: 'private' })
  const carl = await backend.user({ name: 'Carl Classmates', grade: 11, privacy: 'classmates' })
  const sara = await backend.user({ name: 'Sara School', grade: 12, privacy: 'school' })
  const kim = await backend.user({ name: 'Kim Classmate', grade: 11, privacy: 'classmates' })
  const omar = await backend.user({ name: 'Omar Outsider', grade: 10, privacy: 'classmates' })
  const gina = await backend.user({ name: 'Gina Granted', grade: 9, privacy: 'classmates' })
  const ada = await backend.user({ name: 'Ada Admin', grade: 12, privacy: 'classmates', admin: true })
  const uma = await backend.user({ name: 'Uma Suspended', grade: 11, privacy: 'school' })
  await arrange(backend, {
    courses: [
      { id: PHYSICS_COURSE, name: 'Zeta Shared Physics' },
      { id: ART_COURSE, name: 'Zeta Outside Art' },
      { id: PAULA_COURSE, name: 'Zeta Paula Elective' },
      { id: CARL_COURSE, name: 'Zeta Carl Elective' },
      { id: SARA_COURSE, name: 'Zeta Sara Elective' },
    ],
    classes: [
      { id: PHYSICS, courseId: PHYSICS_COURSE, teacher: 'Newton', slots: [{ day: 'A', period: 1 }] },
      { id: ART, courseId: ART_COURSE, teacher: 'Kahlo', slots: [{ day: 'B', period: 2 }] },
      { id: PAULA_ELECTIVE, courseId: PAULA_COURSE, teacher: 'Blue', slots: [{ day: 'A', period: 3 }] },
      { id: CARL_ELECTIVE, courseId: CARL_COURSE, teacher: 'Green', slots: [{ day: 'A', period: 4 }], doublePeriod: true },
      { id: SARA_ELECTIVE, courseId: SARA_COURSE, teacher: 'Gold', slots: [{ day: 'A', period: 5 }, { day: 'B', period: 5 }] },
    ],
    enrollments: [
      { id: fixtureId('e', 1), student: paula, classId: PHYSICS },
      { id: fixtureId('e', 2), student: carl, classId: PHYSICS },
      { id: fixtureId('e', 3), student: sara, classId: PHYSICS },
      { id: fixtureId('e', 4), student: kim, classId: PHYSICS },
      { id: fixtureId('e', 5), student: uma, classId: PHYSICS },
      { id: fixtureId('e', 6), student: omar, classId: ART },
      { id: fixtureId('e', 7), student: gina, classId: ART },
      { id: fixtureId('e', 8), student: paula, classId: PAULA_ELECTIVE },
      { id: fixtureId('e', 9), student: carl, classId: CARL_ELECTIVE },
      { id: fixtureId('e', 10), student: sara, classId: SARA_ELECTIVE, term: 'full_year' },
    ],
  })
  for (const owner of [paula, carl, sara]) await backend.as(owner).rpc('allow_schedule_access', { p_viewer_id: gina.id })
  await setSuspended(backend, uma, true)
  return { paula, carl, sara, kim, omar, gina, ada, uma }
}

function names(rows: NamedRow[]): string[] {
  return rows.map((row) => row.full_name)
}

scenario('full schedules: viewer x owner privacy matrix', async (backend) => {
  const cast = await matrixCast(backend)
  const { paula, carl, sara, kim, omar, gina, ada, uma } = cast
  // [owner, viewer, may view]
  const matrix: Array<[TestUser, TestUser, boolean]> = []
  for (const owner of [paula, carl, sara]) {
    matrix.push([owner, owner, true], [owner, ada, true], [owner, gina, true])
  }
  matrix.push([paula, kim, false], [carl, kim, true], [sara, kim, true])
  matrix.push([paula, omar, false], [carl, omar, false], [sara, omar, true])

  for (const [owner, viewer, allowed] of matrix) {
    if (allowed) {
      const rows = await backend.as(viewer).rpc<Array<Record<string, unknown>>>('get_visible_schedule', { p_student_id: owner.id })
      expect(rows).toHaveLength(2)
    } else {
      expect(await backend.as(viewer).rpcError('get_visible_schedule', { p_student_id: owner.id })).toMatchObject({ code: '42501', message: 'schedule_not_visible' })
    }
  }
  for (const owner of [paula, carl, sara]) {
    expect(await backend.as(uma).rpcError('get_visible_schedule', { p_student_id: owner.id })).toMatchObject({ code: '42501', message: 'active_account_required' })
    expect((await backend.anon.rpcError('get_visible_schedule', { p_student_id: owner.id })).code).toBe('42501')
  }

  // Every field of one visible schedule: ordered by first period then course name, slots by day then period.
  const saraSchedule = await backend.as(kim).rpc<Array<Record<string, unknown>>>('get_visible_schedule', { p_student_id: sara.id })
  expect(saraSchedule).toEqual([
    {
      enrollment_id: fixtureId('e', 3), class_id: PHYSICS, course_name_id: PHYSICS_COURSE, course_name: 'Zeta Shared Physics',
      course_term_policy: 'full_year', teacher_last_name: 'Newton', academic_term: 'full_year', is_double_period: false,
      meeting_slots: [{ day_type: 'A', period_number: 1 }], created_at: expect.any(String),
    },
    {
      enrollment_id: fixtureId('e', 10), class_id: SARA_ELECTIVE, course_name_id: SARA_COURSE, course_name: 'Zeta Sara Elective',
      course_term_policy: 'full_year', teacher_last_name: 'Gold', academic_term: 'full_year', is_double_period: false,
      meeting_slots: [{ day_type: 'A', period_number: 5 }, { day_type: 'B', period_number: 5 }], created_at: expect.any(String),
    },
  ])
  expect((await backend.as(gina).rpc<Array<{ is_double_period: boolean }>>('get_visible_schedule', { p_student_id: carl.id }))[1].is_double_period).toBe(true)

  // A suspended owner is invisible to students, but an administrator still sees the schedule.
  expect(await backend.as(kim).rpcError('get_visible_schedule', { p_student_id: uma.id })).toMatchObject({ code: '42501', message: 'schedule_not_visible' })
  expect(await backend.as(ada).rpc<unknown[]>('get_visible_schedule', { p_student_id: uma.id })).toHaveLength(1)
  // Null or unknown students are simply not visible.
  expect(await backend.as(kim).rpcError('get_visible_schedule', { p_student_id: null })).toMatchObject({ code: '42501', message: 'schedule_not_visible' })
  expect(await backend.as(ada).rpc('get_visible_schedule', { p_student_id: '00000000-0000-4000-8000-0000000000ff' })).toEqual([])
})

scenario('student directories: viewer x owner privacy matrix with masked names', async (backend) => {
  const { paula, carl, sara, kim, omar, gina, ada, uma } = await matrixCast(backend)

  const kimView = await backend.as(kim).rpc<DirectoryRow[]>('search_student_directory')
  expect(kimView.map((row) => [row.full_name, row.can_view_schedule, row.shared_class_count])).toEqual([
    ['Ada', false, 0],
    ['Carl Classmates', true, 1],
    ['Gina', false, 0],
    ['Omar', false, 0],
    ['Paula', false, 0],
    ['Sara School', true, 1],
  ])
  const omarView = await backend.as(omar).rpc<DirectoryRow[]>('search_student_directory')
  expect(names(omarView)).toEqual(['Ada', 'Carl', 'Gina Granted', 'Kim', 'Paula', 'Sara School'])
  const ginaView = await backend.as(gina).rpc<DirectoryRow[]>('search_student_directory')
  expect(names(ginaView)).toEqual(['Ada', 'Carl Classmates', 'Kim', 'Omar Outsider', 'Paula Private', 'Sara School'])
  // Administrators see every active student, and need no schedule of their own.
  const adaView = await backend.as(ada).rpc<DirectoryRow[]>('search_student_directory')
  expect(names(adaView)).toEqual(['Carl Classmates', 'Gina Granted', 'Kim Classmate', 'Omar Outsider', 'Paula Private', 'Sara School'])
  await backend.as(paula).rpc('search_student_directory')

  const accessViews: Array<Array<DirectoryRow & { they_can_view_yours: string; you_can_view_theirs: string }>> = []
  for (const viewer of [paula, carl, sara, kim, omar, gina, ada]) {
    accessViews.push(await backend.as(viewer).rpc('search_student_access_directory', {}))
  }
  const paulaAccess = accessViews[0]
  expect(paulaAccess.map((row) => [row.full_name, row.they_can_view_yours, row.you_can_view_theirs])).toEqual([
    ['Ada', 'admin', 'private'],
    ['Carl Classmates', 'no_access', 'shared_class'],
    ['Gina', 'approved_by_you', 'private'],
    ['Kim Classmate', 'no_access', 'shared_class'],
    ['Omar', 'no_access', 'private'],
    ['Sara School', 'no_access', 'everyone_allowed'],
  ])
  expect(accessViews[5].find((row) => row.student_id === paula.id)).toMatchObject({ full_name: 'Paula Private', you_can_view_theirs: 'approved_by_them', they_can_view_yours: 'no_access' })

  for (const name of ['search_student_directory', 'search_student_access_directory']) {
    expect(await backend.as(uma).rpcError(name)).toMatchObject({ code: '42501', message: 'active_account_required' })
    expect((await backend.anon.rpcError(name)).code).toBe('42501')
  }
})

scenario('directory filters never reveal hidden names or schedules', async (backend) => {
  const { paula, carl, sara, kim } = await matrixCast(backend)
  const search = (args: Record<string, unknown>) => backend.as(kim).rpc<DirectoryRow[]>('search_student_directory', args)

  // Only the first name of a hidden student can be searched.
  expect(await search({ p_query: 'Paula' })).toEqual([{ student_id: paula.id, full_name: 'Paula', grade: 11, privacy_setting: 'private', shared_class_count: 0, can_view_schedule: false }])
  expect(await search({ p_query: 'Private' })).toEqual([])
  expect(names(await search({ p_query: '  carl   CLASSMATES ' }))).toEqual(['Carl Classmates'])
  // LIKE wildcards in the query behave exactly as in the original.
  expect(names(await search({ p_query: 'c_rl' }))).toEqual(['Carl Classmates'])
  expect(names(await search({ p_query: 'a%l' }))).toEqual(['Carl Classmates', 'Paula', 'Sara School'])
  expect(names(await search({ p_query: 'ra s' }))).toEqual(['Sara School'])
  expect(names(await search({ p_query: '' }))).toHaveLength(6)
  // Course and teacher filters match only students whose schedule the viewer may see.
  expect(await search({ p_course_name: 'Zeta Paula Elective' })).toEqual([])
  expect(await search({ p_teacher_last_name: 'blue' })).toEqual([])
  expect(names(await search({ p_course_name: 'carl elec' }))).toEqual(['Carl Classmates'])
  expect(names(await search({ p_teacher_last_name: 'GREEN' }))).toEqual(['Carl Classmates'])
  expect(names(await search({ p_course_name: 'shared physics' }))).toEqual(['Carl Classmates', 'Sara School'])
  expect(names(await search({ p_course_name: '', p_teacher_last_name: '' }))).toEqual(['Carl Classmates', 'Sara School'])
  expect(names(await search({ p_grade: 12 }))).toEqual(['Ada', 'Sara School'])
  expect(names(await search({ p_grade: 12, p_query: 'sara', p_course_name: 'sara', p_teacher_last_name: 'gold' }))).toEqual(['Sara School'])
  expect((await backend.as(kim).rpcError('search_student_directory', { p_grade: 40000 })).code).toBe('22003')
  expect((await backend.as(kim).rpcError('search_student_directory', { p_grade: 'eleven' })).code).toBe('22P02')
  await backend.as(kim).rpc('search_student_access_directory', { p_query: 'a', p_grade: 11, p_course_name: 'zeta', p_teacher_last_name: 'n' })

  // A privacy change is reflected immediately everywhere.
  await setPrivacy(backend, paula, 'school')
  expect(names(await search({ p_query: 'Paula Private', p_course_name: '', p_teacher_last_name: '' }))).toEqual(['Paula Private'])
  expect(names(await backend.as(kim).rpc<ClassmateRow[]>('get_classmates'))).toContain('Paula Private')
  expect(names(await backend.as(kim).rpc<NamedRow[]>('get_class_members', { p_class_id: PHYSICS }))).toContain('Paula Private')
  void carl
  void sara
})

scenario('classmates and class rosters: viewer x owner privacy matrix', async (backend) => {
  const { paula, carl, sara, kim, omar, gina, ada, uma } = await matrixCast(backend)

  // Classmates show full names, even of private students, but not their schedules.
  const kimClassmates = await backend.as(kim).rpc<ClassmateRow[]>('get_classmates')
  expect(kimClassmates).toEqual([
    { student_id: carl.id, full_name: 'Carl Classmates', grade: 11, privacy_setting: 'classmates', shared_course_names: ['Zeta Shared Physics'], can_view_schedule: true },
    { student_id: paula.id, full_name: 'Paula Private', grade: 11, privacy_setting: 'private', shared_course_names: ['Zeta Shared Physics'], can_view_schedule: false },
    { student_id: sara.id, full_name: 'Sara School', grade: 12, privacy_setting: 'school', shared_course_names: ['Zeta Shared Physics'], can_view_schedule: true },
  ])
  expect(names(await backend.as(omar).rpc<ClassmateRow[]>('get_classmates'))).toEqual(['Gina Granted'])
  expect(await backend.as(ada).rpc('get_classmates')).toEqual([])
  await backend.as(paula).rpc('get_classmates')
  expect(await backend.as(uma).rpcError('get_classmates')).toMatchObject({ code: '42501', message: 'active_account_required' })

  const roster = (viewer: TestUser) => backend.as(viewer).rpc<NamedRow[]>('get_class_members', { p_class_id: PHYSICS })
  expect((await roster(kim)).map((row) => [row.full_name, row.can_view_schedule])).toEqual([
    ['Carl Classmates', true], ['Kim Classmate', true], ['Paula Private', false], ['Sara School', true],
  ])
  expect(names(await roster(paula))).toEqual(['Carl Classmates', 'Kim Classmate', 'Paula Private', 'Sara School'])
  expect(names(await roster(omar))).toEqual(['Sara School'])
  expect(names(await roster(gina))).toEqual(['Carl Classmates', 'Paula Private', 'Sara School'])
  // Administrators also see suspended members.
  expect(names(await roster(ada))).toEqual(['Carl Classmates', 'Kim Classmate', 'Paula Private', 'Sara School', 'Uma Suspended'])
  expect(await backend.as(uma).rpcError('get_class_members', { p_class_id: PHYSICS })).toMatchObject({ code: '42501', message: 'active_account_required' })
  expect((await backend.anon.rpcError('get_class_members', { p_class_id: PHYSICS })).code).toBe('42501')
  expect(names(await backend.as(omar).rpc<NamedRow[]>('get_class_members', { p_class_id: CARL_ELECTIVE }))).toEqual([])
  // Day and period are ignored for classes without flexible attendance.
  expect(names(await backend.as(kim).rpc<NamedRow[]>('get_class_members', { p_class_id: PAULA_ELECTIVE, p_day_type: 'B', p_period_number: 9 }))).toEqual([])
  expect(await backend.as(kim).rpcError('get_class_members', { p_class_id: '00000000-0000-4000-8000-0000000000ff' })).toMatchObject({ code: 'P0002', message: 'class_not_found' })
  expect(await backend.as(kim).rpcError('get_class_members', { p_class_id: null })).toMatchObject({ code: 'P0002', message: 'class_not_found' })
  expect((await backend.as(kim).rpcError('get_class_members', { p_class_id: PHYSICS, p_day_type: 'C' })).code).toBe('22P02')
})

scenario('deleted accounts disappear from every read', async (backend) => {
  const { sara, kim, ada } = await matrixCast(backend)
  await setDeleted(backend, sara)
  expect(names(await backend.as(kim).rpc<DirectoryRow[]>('search_student_directory'))).not.toContain('Sara School')
  expect(names(await backend.as(kim).rpc<ClassmateRow[]>('get_classmates'))).not.toContain('Sara School')
  expect(names(await backend.as(kim).rpc<NamedRow[]>('get_class_members', { p_class_id: PHYSICS }))).not.toContain('Sara School')
  expect(await backend.as(kim).rpcError('get_visible_schedule', { p_student_id: sara.id })).toMatchObject({ code: '42501', message: 'schedule_not_visible' })
  expect(await backend.as(kim).rpcError('request_schedule_access', { p_owner_id: sara.id })).toMatchObject({ code: 'P0002', message: 'schedule_access_target_unavailable' })
  // The administrator exception is checked before the owner's account state.
  expect(await backend.as(ada).rpc<unknown[]>('get_visible_schedule', { p_student_id: sara.id })).toHaveLength(2)
  expect(names(await backend.as(ada).rpc<NamedRow[]>('get_class_members', { p_class_id: PHYSICS }))).toContain('Sara School')
  expect(await backend.as(sara).rpcError('get_classmates')).toMatchObject({ code: '42501', message: 'active_account_required' })
})

scenario('class roster privacy (class_roster_privacy.test.sql)', async (backend) => {
  const viewer = await backend.user({ name: 'Roster Viewer', grade: 11, privacy: 'school' })
  const anyone = await backend.user({ name: 'Anyone Student', grade: 11, privacy: 'school' })
  const shared = await backend.user({ name: 'Shared Classmate', grade: 11, privacy: 'classmates' })
  const unshared = await backend.user({ name: 'Unshared Classmate', grade: 11, privacy: 'classmates' })
  const hidden = await backend.user({ name: 'Private Student', grade: 11, privacy: 'private' })
  const admin = await backend.user({ name: 'Roster Admin', grade: 11, privacy: 'school', admin: true })
  const suspendedViewer = await backend.user({ name: 'Suspended Viewer', grade: 11, privacy: 'school' })
  const suspendedMember = await backend.user({ name: 'Suspended Member', grade: 11, privacy: 'school' })
  const noSchedule = await backend.user({ name: 'No Schedule Viewer', grade: 11, privacy: 'school' })
  const [physicsCourse, mathCourse, englishCourse, chemistryCourse] = [1, 2, 3, 4].map((index) => fixtureId('a', index))
  const [physics, math, english, chemistry] = [1, 2, 3, 4].map((index) => fixtureId('c', index))
  await arrange(backend, {
    courses: [
      { id: physicsCourse, name: 'Zeta Roster Physics' }, { id: mathCourse, name: 'Zeta Roster Math' },
      { id: englishCourse, name: 'Zeta Roster English' }, { id: chemistryCourse, name: 'Zeta Roster Chemistry' },
    ],
    classes: [
      { id: physics, courseId: physicsCourse, teacher: 'Newton', slots: [{ day: 'A', period: 1 }] },
      { id: math, courseId: mathCourse, teacher: 'Noether', slots: [{ day: 'A', period: 2 }] },
      { id: english, courseId: englishCourse, teacher: 'Angelou', slots: [{ day: 'B', period: 3 }] },
      { id: chemistry, courseId: chemistryCourse, teacher: 'Curie', slots: [{ day: 'B', period: 4 }] },
    ],
    enrollments: [
      { id: fixtureId('e', 1), student: viewer, classId: physics },
      { id: fixtureId('e', 2), student: shared, classId: physics },
      { id: fixtureId('e', 3), student: hidden, classId: physics },
      { id: fixtureId('e', 4), student: shared, classId: math },
      { id: fixtureId('e', 5), student: anyone, classId: math },
      { id: fixtureId('e', 6), student: hidden, classId: math },
      { id: fixtureId('e', 7), student: suspendedMember, classId: math },
      { id: fixtureId('e', 8), student: unshared, classId: english },
      // Inactive history is not part of a roster or visible schedule.
      { id: fixtureId('e', 9), student: anyone, classId: chemistry, active: false },
    ],
  })
  await setSuspended(backend, suspendedViewer, true)
  await setSuspended(backend, suspendedMember, true)

  const members = async (caller: TestUser, classId: string) => (await backend.as(caller).rpc<NamedRow[]>('get_class_members', { p_class_id: classId })).map((row) => row.student_id)
  // Sharing Physics makes the Classmates student visible in their Math roster; private and suspended students are hidden.
  expect(await members(viewer, math)).toEqual([anyone.id, shared.id])
  // A shared-class roster identifies the viewer, the Classmates student, and the Private classmate.
  expect(await members(viewer, physics)).toEqual([hidden.id, viewer.id, shared.id])
  expect(await members(viewer, english)).toEqual([])
  expect((await backend.as(viewer).rpc<ClassmateRow[]>('get_classmates')).map((row) => row.student_id)).toEqual([hidden.id, shared.id])
  expect((await backend.as(viewer).rpc<DirectoryRow[]>('search_student_directory', { p_query: '', p_grade: null, p_course_name: null, p_teacher_last_name: null })).some((row) => row.student_id === shared.id)).toBe(true)
  expect(await backend.as(viewer).rpcError('get_visible_schedule', { p_student_id: hidden.id })).toMatchObject({ code: '42501', message: 'schedule_not_visible' })

  // A user without a schedule sees only the Anyone member, and cannot use discovery.
  expect(await members(noSchedule, math)).toEqual([anyone.id])
  expect(await backend.as(noSchedule).rpcError('get_visible_schedule', { p_student_id: shared.id })).toMatchObject({ code: '42501', message: 'schedule_not_visible' })
  expect(await backend.as(noSchedule).rpcError('get_classmates')).toMatchObject({ code: '42501', message: 'schedule_required_for_discovery' })
  expect(await backend.as(noSchedule).rpcError('search_student_directory')).toMatchObject({ code: '42501', message: 'schedule_required_for_discovery' })
  expect(await backend.as(noSchedule).rpcError('search_student_access_directory')).toMatchObject({ code: '42501', message: 'schedule_required_for_discovery' })

  // Administrators see every member, including Private and suspended ones, and their schedules.
  expect(await members(admin, math)).toEqual([anyone.id, hidden.id, shared.id, suspendedMember.id])
  expect(await backend.as(admin).rpc<unknown[]>('get_visible_schedule', { p_student_id: hidden.id })).toHaveLength(2)
  expect(await backend.as(admin).rpc<unknown[]>('get_visible_schedule', { p_student_id: suspendedMember.id })).toHaveLength(1)
  // Inactive enrollments are not part of a visible schedule.
  expect(await backend.as(admin).rpc<unknown[]>('get_visible_schedule', { p_student_id: anyone.id })).toHaveLength(1)

  expect(await backend.as(suspendedViewer).rpcError('get_class_members', { p_class_id: math })).toMatchObject({ code: '42501', message: 'active_account_required' })
  expect((await backend.anon.rpcError('get_class_members', { p_class_id: math })).code).toBe('42501')
})

scenario('archived classes are not rosters or schedule entries, but still connect classmates for privacy', async (backend) => {
  const owner = await backend.user({ name: 'Archive Owner', grade: 11, privacy: 'classmates' })
  const viewer = await backend.user({ name: 'Archive Viewer', grade: 11, privacy: 'classmates' })
  const course = fixtureId('a', 1)
  const archived = fixtureId('c', 1)
  await arrange(backend, {
    courses: [{ id: course, name: 'Zeta Archived Seminar' }],
    classes: [{ id: archived, courseId: course, teacher: 'Hopper', slots: [{ day: 'A', period: 6 }] }],
    enrollments: [{ id: fixtureId('e', 1), student: owner, classId: archived }, { id: fixtureId('e', 2), student: viewer, classId: archived }],
  })
  // Enrollments cannot be created in an archived class, so the class is archived afterwards.
  await fixtureSql(backend, {
    pg: `update public.classes set status = 'archived' where id = '${archived}';`,
    sqlite: `UPDATE classes SET status = 'archived' WHERE id = ?`,
  }, [archived])
  // shares_active_class does not look at the class status.
  expect(await backend.as(viewer).rpc('get_visible_schedule', { p_student_id: owner.id })).toEqual([])
  expect(await backend.as(viewer).rpc('get_classmates')).toEqual([])
  expect(await backend.as(viewer).rpcError('get_class_members', { p_class_id: archived })).toMatchObject({ code: 'P0002', message: 'class_not_found' })
  expect(await backend.as(viewer).rpc<DirectoryRow[]>('search_student_directory')).toEqual([
    { student_id: owner.id, full_name: 'Archive Owner', grade: 11, privacy_setting: 'classmates', shared_class_count: 1, can_view_schedule: true },
  ])
})

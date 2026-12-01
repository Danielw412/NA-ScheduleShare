import { expect } from 'vitest'
import { scenario } from '../support/scenario'
import { classOfEnrollment, courseId, EVENTS, HISTORY, schedule, sections, slots } from './fixtures'

function create(courseNameId: string | null, newCourseName: string | null, teacher: string | null, term: string | null, isDouble: boolean | null, meetingSlots: unknown, confirmed: boolean | null) {
  return {
    p_course_name_id: courseNameId,
    p_new_course_name: newCourseName,
    p_teacher_last_name: teacher,
    p_academic_term: term,
    p_is_double_period: isDouble,
    p_meeting_slots: meetingSlots,
    p_confirmed_no_course_match: confirmed,
  }
}

// Ported from meeting_slot_grid.test.sql.
scenario('sections are created from explicit per-day meeting slots', async (backend) => {
  const student = await backend.user({ privacy: 'private' })
  const me = backend.as(student)

  const patterns: [string, boolean, ReturnType<typeof slots>][] = [
    ['Grid One Both', false, slots('A4', 'B4')],
    ['Grid Two Both', true, slots('A3', 'A4', 'B3', 'B4')],
    ['Grid Asymmetric', true, slots('A4', 'B3', 'B4')],
    ['Grid A Only', false, slots('A6')],
    ['Grid B Only', false, slots('B7')],
  ]
  for (const [name, isDouble, pattern] of patterns) {
    const enrollmentId = await me.rpc<string>('create_class_and_enroll', create(null, name, 'Grid', 'full_year', isDouble, pattern, true))
    await me.rpc('remove_enrollment', { p_enrollment_id: enrollmentId })
  }
  expect(await sections(backend, 'grid one both')).toEqual(['full_year:Grid:grid:active:single:A4,B4'])
  expect(await sections(backend, 'grid two both')).toEqual(['full_year:Grid:grid:active:double:A3,A4,B3,B4'])
  expect(await sections(backend, 'grid asymmetric')).toEqual(['full_year:Grid:grid:active:double:A4,B3,B4'])
  expect(await sections(backend, 'grid a only')).toEqual(['full_year:Grid:grid:active:single:A6'])
  expect(await sections(backend, 'grid b only')).toEqual(['full_year:Grid:grid:active:single:B7'])

  const failures: [unknown, boolean | null, string, string][] = [
    [slots('A2', 'A5'), true, '23514', 'double_period_slots_not_consecutive'],
    [slots('A2', 'A3'), false, '23514', 'normal_class_multiple_periods'],
    [[], false, '23514', 'meeting_slots_required'],
    [null, false, '23514', 'meeting_slots_required'],
    [{ day_type: 'A', period_number: 1 }, false, '23514', 'meeting_slots_required'],
    [slots('A1'), null, '23514', 'double_period_selection_required'],
    [slots('A1', 'B1', 'A2', 'B2', 'A3'), true, '23514', 'too_many_meeting_slots'],
    [slots('A1', 'A2', 'A3'), true, '23514', 'double_period_too_many_slots'],
    [slots('A1', 'B1'), true, '23514', 'double_period_requires_two_slots'],
    [slots('A1', 'A1'), false, '23514', 'duplicate_meeting_slot'],
    [[{ day_type: 'C', period_number: 1 }], false, '23514', 'invalid_meeting_slot'],
    [[{ day_type: 'A', period_number: 10 }], false, '23514', 'invalid_meeting_slot'],
    [[{ day_type: 'A', period_number: null }], false, '23514', 'invalid_meeting_slot'],
    [[{ day_type: 'A' }], false, '23514', 'invalid_meeting_slot'],
    [[1], false, '23514', 'invalid_meeting_slot'],
    [[{ day_type: 'A', period_number: 'x' }], false, '22P02', ''],
    [[{ day_type: 'A', period_number: 1.5 }], false, '22P02', ''],
    [[{ day_type: 'A', period_number: 99999999999 }], false, '22003', ''],
    [[{ day_type: 'a', period_number: 1 }], false, '23514', 'invalid_meeting_slot'],
  ]
  for (const [pattern, isDouble, code, message] of failures) {
    const failure = await me.rpcError('create_class_and_enroll', create(null, 'Grid Failure', 'Grid', 'full_year', isDouble, pattern, true))
    expect(failure.code, JSON.stringify(pattern)).toBe(code)
    if (message) expect(failure.message).toBe(message)
  }
  // Period numbers given as text are converted like Postgres integer input.
  const textPeriod = await me.rpc<string>('create_class_and_enroll', create(null, 'Grid Text Period', 'Grid', 'full_year', false, [{ day_type: 'B', period_number: ' 0x2 ' }], true))
  await me.rpc('remove_enrollment', { p_enrollment_id: textPeriod })
  expect(await sections(backend, 'grid text period')).toEqual(['full_year:Grid:grid:active:single:B2'])
})

scenario('a new course name is created once and reused by its normalized form', async (backend) => {
  const student = await backend.user()
  const other = await backend.user()
  const me = backend.as(student)

  const first = await me.rpc<string>('create_class_and_enroll', create(null, '  Robotics   lab  ', 'Smith', 'full_year', false, slots('A1', 'B1'), true))
  // The same normalized course name and a matching section reuse both.
  const second = await backend.as(other).rpc<string>('create_class_and_enroll', create(null, 'ROBOTICS LAB', '  smith ', 'full_year', false, slots('A1', 'B1'), null))
  expect(await classOfEnrollment(backend, first)).toBe(await classOfEnrollment(backend, second))
  await backend.inspect('robotics course', {
    pg: `select name, normalized_name, status::text as status, source, created_by, term_policy::text as term_policy from public.course_names where normalized_name = 'robotics lab'`,
    sqlite: `select name, normalized_name, status, source, created_by, term_policy from course_names where normalized_name = 'robotics lab'`,
  })
  // Teacher names are compared in search form: "smith" matches "Smith", whose display form wins.
  expect(await sections(backend, 'robotics lab')).toEqual(['full_year:Smith:smith:active:single:A1,B1'])

  // A different pattern is a different section.
  await backend.as(other).rpc('create_class_and_enroll', create(await courseId(backend, 'robotics lab'), null, 'Smith', 'full_year', false, slots('A2', 'B2'), false))
  expect(await sections(backend, 'robotics lab')).toEqual(['full_year:Smith:smith:active:single:A1,B1', 'full_year:Smith:smith:active:single:A2,B2'])
  // Adding a section the student already holds reuses the enrollment (it is excluded from the conflict check).
  const again = await me.rpc<string>('create_class_and_enroll', create(await courseId(backend, 'robotics lab'), null, 'smith', 'full_year', false, slots('B1', 'A1'), false))
  expect(again).toBe(first)

  expect(await schedule(backend, student)).toEqual(['full_year:active:Robotics lab:Smith:A1,B1'])
  await backend.inspect('events', EVENTS)
  await backend.inspect('history', HISTORY)
})

scenario('course and teacher input is validated before anything is written', async (backend) => {
  const student = await backend.user()
  const me = backend.as(student)
  const physics = await courseId(backend, 'academic physics')

  const cases: [Record<string, unknown>, string, string][] = [
    [create(physics, 'Something Else', 'Kim', 'full_year', false, slots('A1'), false), '23514', 'select_or_create_one_course_name'],
    [create(null, 'Brand New Course', 'Kim', 'full_year', false, slots('A1'), false), '23514', 'course_name_duplicate_confirmation_required'],
    [create(null, ' x ', 'Kim', 'full_year', false, slots('A1'), true), '23514', 'course_name_required'],
    [create(null, null, 'Kim', 'full_year', false, slots('A1'), true), '23514', 'course_name_required'],
    [create(physics, null, 'Kim, Joe', 'full_year', false, slots('A1'), false), '23514', 'invalid_teacher_last_name'],
    [create(physics, null, 'Mr. Kim', 'full_year', false, slots('A1'), false), '23514', 'invalid_teacher_last_name'],
    [create(physics, null, null, 'full_year', false, slots('A1'), false), '23514', 'invalid_teacher_last_name'],
    [create(await courseId(backend, 'lunch'), null, 'Cafe', 'semester_1', false, slots('A7', 'B7'), false), 'P0002', 'active_course_name_not_found'],
    [create('00000000-0000-4000-8000-00000000ffff', null, 'Kim', 'full_year', false, slots('A1'), false), 'P0002', 'active_course_name_not_found'],
    // A typed new name that is a disabled course resolves to it and is refused.
    [create(null, 'study hall', 'Kim', 'full_year', false, slots('A1'), true), 'P0002', 'active_course_name_not_found'],
    [create(physics, null, 'Kim', 'semester_1', false, slots('A1'), false), '23514', 'full_year_course_requires_full_year'],
    [create(await courseId(backend, 'creative writing'), null, 'Poe', 'full_year', false, slots('A1'), false), '23514', 'half_credit_course_requires_semester'],
    [create(physics, null, 'Kim', null, false, slots('A1'), false), '23502', ''],
  ]
  for (const [args, code, message] of cases) {
    const failure = await me.rpcError('create_class_and_enroll', args)
    expect(failure.code, JSON.stringify(args)).toBe(code)
    if (message) expect(failure.message).toBe(message)
  }
  expect((await me.rpcError('create_class_and_enroll', { ...create(physics, null, 'Kim', 'full_year', false, slots('A1'), false), p_academic_term: 'fall' })).code).toBe('22P02')

  // A new name typed in another spelling resolves to the existing catalogue entry and its policy.
  const writing = await me.rpc<string>('create_class_and_enroll', create(null, '  creative   WRITING ', 'Poe', 'semester_2', false, slots('B3'), true))
  expect(await schedule(backend, student)).toEqual(['semester_2:active:Creative Writing:Poe:B3'])
  await me.rpc('remove_enrollment', { p_enrollment_id: writing })

  // A name that is another course's alias is refused.
  await backend.sql({
    pg: `insert into public.course_name_aliases (course_name_id, alias, normalized_alias, source) values ($1, 'Physics Academic', 'physics academic', 'admin')`,
    sqlite: `insert into course_name_aliases (id, course_name_id, alias, normalized_alias, source) values ('00000000-0000-4000-8000-0000000000a1', ?, 'Physics Academic', 'physics academic', 'admin')`,
  }, [physics])
  expect(await me.rpcError('create_class_and_enroll', create(null, 'physics   academic', 'Kim', 'full_year', false, slots('A1'), true)))
    .toEqual({ code: '23505', message: 'course_name_conflicts_with_alias' })

  // Nothing above wrote a section or consumed more than the successful call's rate-limit slot.
  await backend.inspect('rate limit events', {
    pg: `select count(*)::int as count from private.rate_limit_events where user_id = $1`,
    sqlite: `select count(*) as count from rate_limit_events where user_id = ?`,
  }, [student.id])
  await backend.inspect('events', EVENTS)
})

// Ported from class_creation_rate_limit.test.sql.
scenario('section creation is rate limited to thirty per hour', async (backend) => {
  const student = await backend.user()
  const physics = await courseId(backend, 'academic physics')
  const insertEvents = (count: number) => backend.sql({
    pg: `insert into private.rate_limit_events (user_id, action_key, created_at) select $1, 'class_create', now() from generate_series(1, ${count})`,
    sqlite: `with recursive n(i) as (select 1 union all select i + 1 from n where i < ${count})
             insert into rate_limit_events (user_id, action_key, created_at) select ?, 'class_create', strftime('%Y-%m-%dT%H:%M:%fZ', 'now') from n`,
  }, [student.id])

  await insertEvents(8)
  const enrollmentId = await backend.as(student).rpc<string>('create_class_and_enroll', create(physics, null, 'Kim', 'full_year', false, slots('A9', 'B9'), false))
  await backend.as(student).rpc('remove_enrollment', { p_enrollment_id: enrollmentId })
  await insertEvents(21)
  expect(await backend.as(student).rpcError('create_class_and_enroll', create(physics, null, 'Kim', 'full_year', false, slots('A9', 'B9'), false)))
    .toEqual({ code: 'P0001', message: 'rate_limit_exceeded' })
  await backend.inspect('rate limit events', {
    pg: `select count(*)::int as count from private.rate_limit_events where user_id = $1`,
    sqlite: `select count(*) as count from rate_limit_events where user_id = ?`,
  }, [student.id])
})

// Ported from special_course_teachers_na.test.sql.
scenario('Lunch and Study Hall sections always have the teacher N/A', async (backend) => {
  const student = await backend.user()
  const other = await backend.user()
  const third = await backend.user()
  const lunch = await courseId(backend, 'lunch - nash')
  const studyHall = await courseId(backend, 'study hall - nash')

  const lunchEnrollment = await backend.as(student).rpc<string>('create_class_and_enroll', create(lunch, null, 'Cafe', 'semester_1', false, slots('A7', 'B7'), false))
  await backend.as(student).rpc('create_class_and_enroll', create(studyHall, null, 'Advisor', 'full_year', false, slots('A8'), false))
  await backend.as(student).rpc('create_class_and_enroll', create(await courseId(backend, 'academic physics'), null, 'Kim', 'full_year', false, slots('A9', 'B9'), false))
  // A different typed teacher does not match the N/A section in search form, so another N/A section is created.
  await backend.as(other).rpc('create_class_and_enroll', create(lunch, null, 'Someone', 'semester_1', false, slots('A7', 'B7'), false))
  // Typing N/A matches the oldest existing section.
  const shared = await backend.as(third).rpc<string>('create_class_and_enroll', create(lunch, null, 'N/A', 'semester_1', false, slots('A7', 'B7'), false))

  expect(await sections(backend, 'lunch - nash')).toEqual([
    'semester_1:N/A:n/a:active:single:A7,B7',
    'semester_1:N/A:n/a:active:single:A7,B7',
  ])
  expect(await sections(backend, 'study hall - nash')).toEqual(['full_year:N/A:n/a:active:single:A8'])
  expect(await sections(backend, 'academic physics')).toEqual(['full_year:Kim:kim:active:single:A9,B9'])
  expect(await classOfEnrollment(backend, shared)).toBe(await classOfEnrollment(backend, lunchEnrollment))
  await backend.inspect('events', EVENTS)
})

scenario('only active signed-in students can create sections', async (backend) => {
  const suspended = await backend.user({ suspended: 'Spam' })
  const physics = await courseId(backend, 'academic physics')
  const args = create(physics, null, 'Kim', 'full_year', false, slots('A1', 'B1'), false)
  expect(await backend.as(suspended).rpcError('create_class_and_enroll', args)).toEqual({ code: '42501', message: 'active_account_required' })
  expect((await backend.anon.rpcError('create_class_and_enroll', args)).code).toBe('42501')
  // The original granted service_role EXECUTE, but the function body lived in a schema only signed-in users could use.
  expect((await backend.service.rpcError('create_class_and_enroll', args)).code).toBe('42501')
  expect((await backend.as(suspended).rpcError('create_class_and_enroll', { p_course_name_id: physics })).code).toBe('PGRST202')
})

import { expect } from 'vitest'
import { scenario, type ScenarioBackend } from '../support/scenario'
import { courseId, EVENTS, HISTORY, schedule, section, slots, type Slot } from './fixtures'

function enroll(classId: string, term: string, meetingSlots?: Slot[]) {
  const args: Record<string, unknown> = { p_class_id: classId, p_academic_term: term }
  if (meetingSlots !== undefined) args.p_meeting_slots = meetingSlots
  return args
}

function replace(enrollmentId: string | null, classId: string | null, term: string | null, meetingSlots?: Slot[] | null) {
  const args: Record<string, unknown> = { p_enrollment_id: enrollmentId, p_new_class_id: classId, p_academic_term: term }
  if (meetingSlots !== undefined) args.p_meeting_slots = meetingSlots
  return args
}

function updateSchedule(enrollmentId: string | null, term: string | null, meetingSlots: unknown) {
  return { p_enrollment_id: enrollmentId, p_academic_term: term, p_meeting_slots: meetingSlots }
}

const NOT_FOUND = { code: 'P0002', message: 'active_enrollment_not_found' }

/** `updated_at` of one enrollment, compared with the row's `created_at`. */
async function enrollmentTimes(backend: ScenarioBackend, enrollmentId: string): Promise<{ created_at: string; updated_at: string }> {
  const rows = await backend.sql<{ created_at: string; updated_at: string }>({
    pg: `select to_char(created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US') as created_at,
                to_char(updated_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US') as updated_at
         from public.class_enrollments where id = $1`,
    sqlite: 'select created_at, updated_at from class_enrollments where id = ?',
  }, [enrollmentId])
  return rows[0]
}

scenario('replace_enrollment swaps a class for another section and records the change', async (backend) => {
  const organizer = await backend.user({ admin: true })
  const student = await backend.user()
  const me = backend.as(student)
  const curie = await section(backend, organizer, { course: 'academic physics', teacher: 'Curie', term: 'full_year', slots: slots('A2') })
  const bohr = await section(backend, organizer, { course: 'academic physics', teacher: 'Bohr', term: 'full_year', slots: slots('B3') })
  const poe = await section(backend, organizer, { course: 'creative writing', teacher: 'Poe', term: 'semester_1', slots: slots('B3') })
  const gym = await section(backend, organizer, { course: 'gym', teacher: 'Coach', term: 'full_year', slots: slots('A5') })

  const physics = await me.rpc<string>('enroll_in_class', enroll(curie, 'full_year'))
  await me.rpc('enroll_in_class', enroll(poe, 'semester_1'))
  const before = await enrollmentTimes(backend, physics)

  // A replacement is checked against the rest of the schedule, ignoring the class it replaces.
  expect(await me.rpcError('replace_enrollment', replace(physics, bohr, 'full_year'))).toEqual({ code: '23514', message: 'schedule_conflict' })
  expect(await me.rpcError('replace_enrollment', replace(physics, bohr, 'semester_1'))).toEqual({ code: '23514', message: 'full_year_course_requires_full_year' })
  expect(await me.rpcError('replace_enrollment', replace(physics, bohr, 'full_year', slots('A2')))).toEqual({ code: '23514', message: 'class_meeting_slots_locked' })
  expect(await me.rpcError('replace_enrollment', replace(physics, '00000000-0000-4000-8000-00000000ffff', 'full_year')))
    .toEqual({ code: 'P0002', message: 'active_class_not_found' })
  expect(await me.rpcError('replace_enrollment', replace(physics, null, 'full_year'))).toEqual({ code: 'P0002', message: 'active_class_not_found' })
  expect(await schedule(backend, student)).toEqual(['full_year:active:Academic Physics:Curie:A2', 'semester_1:active:Creative Writing:Poe:B3'])

  await me.rpc('remove_enrollment', { p_enrollment_id: await poeEnrollment(backend, student.id) })
  const replaced = await me.rpc<string>('replace_enrollment', replace(physics, bohr, 'full_year'))
  expect(replaced).not.toBe(physics)
  expect(await schedule(backend, student)).toEqual([
    'full_year:active:Academic Physics:Bohr:B3',
    'full_year:inactive:Academic Physics:Curie:A2',
    'semester_1:inactive:Creative Writing:Poe:B3',
  ])
  // STRICT tables have no set_updated_at trigger in the port: the deactivation must stamp updated_at itself.
  const after = await enrollmentTimes(backend, physics)
  expect(after.updated_at > before.updated_at).toBe(true)
  expect(after.created_at).toBe(before.created_at)

  // Replacing back reactivates the earlier enrollment in that section.
  const back = await me.rpc<string>('replace_enrollment', replace(replaced, curie, 'full_year', null))
  expect(back).toBe(physics)

  // Replacing with the same section only edits its own pattern and term.
  const gymEnrollment = await me.rpc<string>('enroll_in_class', enroll(gym, 'full_year', slots('A5')))
  expect(await me.rpc('replace_enrollment', replace(gymEnrollment, gym, 'semester_2', slots('A5', 'B5')))).toBe(gymEnrollment)
  expect(await schedule(backend, student)).toEqual([
    'full_year:active:Academic Physics:Curie:A2',
    'full_year:inactive:Academic Physics:Bohr:B3',
    'semester_1:inactive:Creative Writing:Poe:B3',
    'semester_2:active:Gym:Coach:A5,B5',
  ])
  await backend.inspect('history', HISTORY)
  await backend.inspect('events', EVENTS)
})

async function poeEnrollment(backend: ScenarioBackend, studentId: string): Promise<string> {
  const rows = await backend.sql<{ id: string }>({
    pg: `select e.id::text as id from public.class_enrollments e join public.classes c on c.id = e.class_id
         where e.student_id = $1 and c.teacher_last_name = 'Poe'`,
    sqlite: `select e.id from class_enrollments e join classes c on c.id = e.class_id where e.student_id = ? and c.teacher_last_name = 'Poe'`,
  }, [studentId])
  return rows[0].id
}

scenario('replacing with a full-year lunch enrolls both semesters', async (backend) => {
  const organizer = await backend.user()
  const student = await backend.user()
  const me = backend.as(student)
  const lunchFall = await section(backend, organizer, { course: 'lunch - nash', teacher: 'N/A', term: 'semester_1', slots: slots('A7', 'B7') })
  const lunchLate = await section(backend, organizer, { course: 'lunch - nash', teacher: 'N/A', term: 'semester_1', slots: slots('A8', 'B8') })

  const first = await me.rpc<string>('enroll_in_class', enroll(lunchFall, 'semester_1'))
  const result = await me.rpc<string>('replace_enrollment', replace(first, lunchLate, 'full_year'))
  expect(result).not.toBe(first)
  expect(await schedule(backend, student)).toEqual([
    'semester_1:active:Lunch - NASH:N/A:A8,B8',
    'semester_1:inactive:Lunch - NASH:N/A:A7,B7',
    'semester_2:active:Lunch - NASH:N/A:A8,B8',
  ])
  // A semester lunch replaced by a semester lunch is an ordinary replacement.
  const reactivated = await me.rpc<string>('replace_enrollment', replace(result, lunchFall, 'semester_1'))
  expect(reactivated).toBe(first)
  await backend.inspect('history', HISTORY)
  await backend.inspect('events', EVENTS)
})

// Ported from semester_enrollment_patterns.test.sql (create-and-replace).
scenario('create_class_and_replace_enrollment replaces atomically', async (backend) => {
  const organizer = await backend.user()
  const student = await backend.user()
  const other = await backend.user()
  const me = backend.as(student)
  const curie = await section(backend, organizer, { course: 'academic physics', teacher: 'Curie', term: 'full_year', slots: slots('A2') })
  const physics = await courseId(backend, 'academic physics')
  const enrollmentId = await me.rpc<string>('enroll_in_class', enroll(curie, 'full_year'))
  const create = (target: string | null, teacher: string, pattern: unknown) => ({
    p_enrollment_id: target, p_course_name_id: physics, p_new_course_name: null, p_teacher_last_name: teacher,
    p_academic_term: 'full_year', p_is_double_period: false, p_meeting_slots: pattern, p_confirmed_no_course_match: false,
  })

  // A failing creation keeps the original enrollment active.
  expect(await me.rpcError('create_class_and_replace_enrollment', create(enrollmentId, 'Dr. Who', slots('A6'))))
    .toEqual({ code: '23514', message: 'invalid_teacher_last_name' })
  expect(await me.rpcError('create_class_and_replace_enrollment', create(enrollmentId, 'Bohr', [])))
    .toEqual({ code: '23514', message: 'meeting_slots_required' })
  expect(await backend.as(other).rpcError('create_class_and_replace_enrollment', create(enrollmentId, 'Bohr', slots('A6')))).toEqual(NOT_FOUND)
  expect(await me.rpcError('create_class_and_replace_enrollment', create(null, 'Bohr', slots('A6')))).toEqual(NOT_FOUND)
  expect((await backend.anon.rpcError('create_class_and_replace_enrollment', create(enrollmentId, 'Bohr', slots('A6')))).code).toBe('42501')
  expect(await schedule(backend, student)).toEqual(['full_year:active:Academic Physics:Curie:A2'])

  const replaced = await me.rpc<string>('create_class_and_replace_enrollment', create(enrollmentId, 'Bohr', slots('A6', 'B6')))
  expect(replaced).not.toBe(enrollmentId)
  expect(await schedule(backend, student)).toEqual(['full_year:active:Academic Physics:Bohr:A6,B6', 'full_year:inactive:Academic Physics:Curie:A2'])
  expect(await me.rpcError('create_class_and_replace_enrollment', create(enrollmentId, 'Bohr', slots('A6')))).toEqual(NOT_FOUND)
  await backend.inspect('rate limit events', {
    pg: `select user_id, count(*)::int as count from private.rate_limit_events group by user_id order by user_id`,
    sqlite: `select user_id, count(*) as count from rate_limit_events group by user_id order by user_id`,
  })
  await backend.inspect('history', HISTORY)
  await backend.inspect('events', EVENTS)
})

scenario('update_enrollment_schedule and update_enrollment_term edit one enrollment', async (backend) => {
  const organizer = await backend.user()
  const student = await backend.user()
  const other = await backend.user()
  const me = backend.as(student)
  const gym = await section(backend, organizer, { course: 'gym', teacher: 'Coach', term: 'full_year', slots: slots('A5') })
  const writing = await section(backend, organizer, { course: 'creative writing', teacher: 'Poe', term: 'semester_1', slots: slots('B6') })
  const physics = await section(backend, organizer, { course: 'academic physics', teacher: 'Curie', term: 'full_year', slots: slots('A2') })
  const gymEnrollment = await me.rpc<string>('enroll_in_class', enroll(gym, 'full_year', slots('A5')))
  await me.rpc('enroll_in_class', enroll(writing, 'semester_1'))
  const physicsEnrollment = await me.rpc<string>('enroll_in_class', enroll(physics, 'full_year'))

  // No change: nothing is written.
  expect(await me.rpc('update_enrollment_schedule', updateSchedule(gymEnrollment, 'full_year', slots('A5')))).toBeNull()
  // The pattern changes (Gym meets on B instead of A).
  await me.rpc('update_enrollment_schedule', updateSchedule(gymEnrollment, 'full_year', slots('B5')))
  // The semester pattern collides with Creative Writing on B6 in Semester 1, but not in Semester 2.
  expect(await me.rpcError('update_enrollment_schedule', updateSchedule(gymEnrollment, 'semester_1', slots('A6', 'B6'))))
    .toEqual({ code: '23514', message: 'schedule_conflict' })
  await me.rpc('update_enrollment_schedule', updateSchedule(gymEnrollment, 'semester_2', slots('B6', 'A6')))
  expect(await me.rpcError('update_enrollment_schedule', updateSchedule(gymEnrollment, 'semester_2', slots('A5', 'B6'))))
    .toEqual({ code: '23514', message: 'semester_special_requires_same_period' })
  expect(await me.rpcError('update_enrollment_schedule', updateSchedule(gymEnrollment, 'semester_2', null)))
    .toEqual({ code: '23514', message: 'meeting_slots_required' })
  expect(await me.rpcError('update_enrollment_schedule', updateSchedule(gymEnrollment, 'semester_2', [{ day_type: 'C', period_number: 5 }])))
    .toMatchObject({ code: '22P02' })
  expect((await me.rpcError('update_enrollment_schedule', updateSchedule(gymEnrollment, null, slots('A5', 'B5')))).code).toBe('23502')
  expect(await me.rpcError('update_enrollment_schedule', updateSchedule(physicsEnrollment, 'full_year', slots('B2'))))
    .toEqual({ code: '23514', message: 'class_meeting_slots_locked' })
  expect(await backend.as(other).rpcError('update_enrollment_schedule', updateSchedule(gymEnrollment, 'full_year', slots('A5')))).toEqual(NOT_FOUND)
  expect(await me.rpcError('update_enrollment_schedule', updateSchedule(null, 'full_year', slots('A5')))).toEqual(NOT_FOUND)

  // update_enrollment_term keeps the enrollment's own slots.
  expect(await me.rpcError('update_enrollment_term', { p_enrollment_id: gymEnrollment, p_academic_term: 'full_year' }))
    .toEqual({ code: '23514', message: 'full_year_special_requires_one_day' })
  expect(await me.rpcError('update_enrollment_term', { p_enrollment_id: physicsEnrollment, p_academic_term: 'semester_1' }))
    .toEqual({ code: '23514', message: 'full_year_course_requires_full_year' })
  expect(await backend.as(other).rpcError('update_enrollment_term', { p_enrollment_id: gymEnrollment, p_academic_term: 'semester_1' })).toEqual(NOT_FOUND)
  expect(await me.rpcError('update_enrollment_term', { p_enrollment_id: gymEnrollment, p_academic_term: 'semester_1' }))
    .toEqual({ code: '23514', message: 'schedule_conflict' })
  await me.rpc('remove_enrollment', { p_enrollment_id: await poeEnrollment(backend, student.id) })
  expect(await me.rpc('update_enrollment_term', { p_enrollment_id: gymEnrollment, p_academic_term: 'semester_1' })).toBeNull()
  expect((await me.rpcError('update_enrollment_term', { p_enrollment_id: gymEnrollment, p_academic_term: 'winter' })).code).toBe('22P02')

  for (const name of ['update_enrollment_schedule', 'update_enrollment_term']) {
    const args = name === 'update_enrollment_term'
      ? { p_enrollment_id: gymEnrollment, p_academic_term: 'semester_1' }
      : updateSchedule(gymEnrollment, 'semester_1', slots('A5', 'B5'))
    expect((await backend.anon.rpcError(name, args)).code).toBe('42501')
    expect((await backend.service.rpcError(name, args)).code).toBe('42501')
  }
  expect(await schedule(backend, student)).toEqual([
    'full_year:active:Academic Physics:Curie:A2',
    'semester_1:active:Gym:Coach:A6,B6',
    'semester_1:inactive:Creative Writing:Poe:B6',
  ])
  await backend.inspect('history', HISTORY)
  await backend.inspect('events', EVENTS)
})

// Ported from clear_schedule.test.sql.
scenario('clear_my_schedule deactivates only the caller’s enrollments', async (backend) => {
  const organizer = await backend.user()
  const student = await backend.user()
  const classmate = await backend.user()
  const suspended = await backend.user({ suspended: 'Spam' })
  const one = await section(backend, organizer, { course: 'academic physics', teacher: 'One', term: 'full_year', slots: slots('A1') })
  const two = await section(backend, organizer, { course: 'creative writing', teacher: 'Two', term: 'semester_2', slots: slots('B2') })
  const gym = await section(backend, organizer, { course: 'gym', teacher: 'Coach', term: 'full_year', slots: slots('A5') })
  const physicsEnrollment = await backend.as(student).rpc<string>('enroll_in_class', enroll(one, 'full_year'))
  await backend.as(student).rpc('enroll_in_class', enroll(two, 'semester_2'))
  // History snapshots the section's default slots, not the student's own pattern.
  await backend.as(student).rpc('enroll_in_class', enroll(gym, 'semester_1', slots('A5', 'B5')))
  await backend.as(classmate).rpc('enroll_in_class', enroll(one, 'full_year'))
  const before = await enrollmentTimes(backend, physicsEnrollment)

  expect(await backend.as(student).rpc('clear_my_schedule')).toBe(3)
  expect(await schedule(backend, student)).toEqual([
    'full_year:inactive:Academic Physics:One:A1',
    'semester_1:inactive:Gym:Coach:A5,B5',
    'semester_2:inactive:Creative Writing:Two:B2',
  ])
  expect(await schedule(backend, classmate)).toEqual(['full_year:active:Academic Physics:One:A1'])
  const after = await enrollmentTimes(backend, physicsEnrollment)
  expect(after.updated_at > before.updated_at).toBe(true)
  await backend.inspect('sections kept', {
    pg: `select count(*)::int as count from public.classes where id in ($1, $2, $3)`,
    sqlite: 'select count(*) as count from classes where id in (?, ?, ?)',
  }, [one, two, gym])

  expect(await backend.as(student).rpc('clear_my_schedule')).toBe(0)
  expect(await backend.as(suspended).rpcError('clear_my_schedule')).toEqual({ code: '42501', message: 'active_account_required' })
  expect((await backend.anon.rpcError('clear_my_schedule')).code).toBe('42501')
  expect((await backend.service.rpcError('clear_my_schedule')).code).toBe('42501')
  await backend.inspect('history', HISTORY)
  await backend.inspect('events', EVENTS)
})

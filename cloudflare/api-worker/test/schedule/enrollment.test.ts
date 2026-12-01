import { expect } from 'vitest'
import { scenario } from '../support/scenario'
import { courseId, EVENTS, HISTORY, schedule, section, sections, slots, type Slot } from './fixtures'

function enroll(classId: string, term: string | null, meetingSlots?: Slot[] | null, allowConflict?: boolean) {
  const args: Record<string, unknown> = { p_class_id: classId, p_academic_term: term }
  if (allowConflict !== undefined) args.p_allow_conflict = allowConflict
  if (meetingSlots !== undefined) args.p_meeting_slots = meetingSlots
  return args
}

// Ported from semester_enrollment_patterns.test.sql.
scenario('semester and A/B-day conflict planes are independent', async (backend) => {
  const organizer = await backend.user({ admin: true })
  const one = await backend.user({ privacy: 'private' })
  const two = await backend.user({ privacy: 'private' })
  const three = await backend.user({ privacy: 'private' })

  const full = await section(backend, organizer, { course: 'academic physics', teacher: 'Full', term: 'full_year', slots: slots('A1', 'B1') })
  const fall = await section(backend, organizer, { course: 'creative writing', teacher: 'Fall', term: 'semester_1', slots: slots('A2') })
  const spring = await section(backend, organizer, { course: 'creative writing', teacher: 'Spring', term: 'semester_2', slots: slots('A2') })
  const aOnly = await section(backend, organizer, { course: 'creative writing', teacher: 'Aonly', term: 'semester_1', slots: slots('A4') })
  const bOnly = await section(backend, organizer, { course: 'creative writing', teacher: 'Bonly', term: 'semester_1', slots: slots('B4') })
  const clash = await section(backend, organizer, { course: 'creative writing', teacher: 'Conflict', term: 'semester_1', slots: slots('A2') })
  const different = await section(backend, organizer, { course: 'academic physics', teacher: 'Different', term: 'full_year', slots: slots('A3', 'B4') })
  const gym = await section(backend, organizer, { course: 'gym', teacher: 'Coach', term: 'semester_1', slots: slots('A5', 'B5') })
  const lunchFall = await section(backend, organizer, { course: 'lunch - nash', teacher: 'Cafe', term: 'semester_1', slots: slots('A7', 'B7') })
  const lunchSpring = await section(backend, organizer, { course: 'lunch - nash', teacher: 'Cafe', term: 'semester_2', slots: slots('A8', 'B8') })
  const studyHall = await section(backend, organizer, { course: 'study hall - nash', teacher: 'N/A', term: 'full_year', slots: slots('A9') })

  const me = backend.as(one)
  await me.rpc('enroll_in_class', enroll(full, 'full_year'))
  await me.rpc('enroll_in_class', enroll(fall, 'semester_1'))
  await me.rpc('enroll_in_class', enroll(spring, 'semester_2'))
  await me.rpc('enroll_in_class', enroll(aOnly, 'semester_1'))
  await me.rpc('enroll_in_class', enroll(bOnly, 'semester_1'))
  expect(await me.rpcError('enroll_in_class', enroll(clash, 'semester_1'))).toEqual({ code: '23514', message: 'schedule_conflict' })
  // allow_conflict was a legacy escape hatch and no longer bypasses the check.
  expect(await me.rpcError('enroll_in_class', enroll(clash, 'semester_1', null, true))).toEqual({ code: '23514', message: 'schedule_conflict' })
  expect(await me.rpcError('enroll_in_class', enroll(full, 'full_year', slots('A9'))))
    .toEqual({ code: '23514', message: 'class_meeting_slots_locked' })
  await me.rpc('enroll_in_class', enroll(gym, 'semester_1', slots('A5', 'B5')))
  // Study Hall may meet in the same period on both days for the full year.
  await me.rpc('enroll_in_class', enroll(studyHall, 'full_year', slots('A9', 'B9')))

  await backend.as(two).rpc('enroll_in_class', enroll(gym, 'full_year', slots('B5')))
  expect(await backend.as(two).rpcError('enroll_in_class', enroll(gym, 'full_year', slots('A5', 'B5'))))
    .toEqual({ code: '23514', message: 'full_year_special_requires_one_day' })
  expect(await backend.as(two).rpcError('enroll_in_class', enroll(gym, 'semester_2', slots('A5'))))
    .toEqual({ code: '23514', message: 'semester_special_requires_every_day' })

  // Identical Semester 1 and Semester 2 lunches collapse into one full-year enrollment.
  const lunchOne = await me.rpc<string>('enroll_in_class', enroll(lunchFall, 'semester_1'))
  const lunchTwo = await me.rpc<string>('enroll_in_class', enroll(lunchFall, 'semester_2'))
  expect(lunchTwo).toBe(lunchOne)
  expect(await me.rpcError('enroll_in_class', enroll(lunchSpring, 'semester_2'))).toEqual({ code: '23514', message: 'lunch_schedule_conflict' })

  // Different lunch periods stay separate semester entries.
  await backend.as(three).rpc('enroll_in_class', enroll(lunchFall, 'semester_1'))
  await backend.as(three).rpc('enroll_in_class', enroll(lunchSpring, 'semester_2'))
  await backend.as(three).rpc('enroll_in_class', enroll(different, 'full_year'))

  expect(await schedule(backend, one)).toEqual([
    'full_year:active:Academic Physics:Full:A1,B1',
    'full_year:active:Lunch - NASH:N/A:A7,B7',
    'full_year:active:Study Hall - NASH:N/A:A9,B9',
    'semester_1:active:Creative Writing:Aonly:A4',
    'semester_1:active:Creative Writing:Bonly:B4',
    'semester_1:active:Creative Writing:Fall:A2',
    'semester_1:active:Gym:Coach:A5,B5',
    'semester_2:active:Creative Writing:Spring:A2',
  ])
  expect(await schedule(backend, two)).toEqual(['full_year:active:Gym:Coach:B5'])
  expect(await schedule(backend, three)).toEqual([
    'full_year:active:Academic Physics:Different:A3,B4',
    'semester_1:active:Lunch - NASH:N/A:A7,B7',
    'semester_2:active:Lunch - NASH:N/A:A8,B8',
  ])
  await backend.inspect('history', HISTORY)
  await backend.inspect('events', EVENTS)
})

scenario('every course term policy is enforced on enrollment', async (backend) => {
  const organizer = await backend.user({ admin: true })
  const student = await backend.user()
  const me = backend.as(student)

  const physics = await section(backend, organizer, { course: 'academic physics', teacher: 'Curie', term: 'full_year', slots: slots('A2') })
  const writing = await section(backend, organizer, { course: 'creative writing', teacher: 'Poe', term: 'semester_1', slots: slots('B3') })
  const vocational = await section(backend, organizer, { course: 'vocational training 9', teacher: 'Shop', term: 'semester_2', slots: slots('A4', 'A5', 'B4', 'B5') })
  const wellness = await section(backend, organizer, { course: 'wellness for life', teacher: 'Well', term: 'full_year', slots: slots('A6') })
  const lunch = await section(backend, organizer, { course: 'lunch - nai', teacher: 'Cafe', term: 'semester_1', slots: slots('A7', 'B7') })
  // No seeded course uses variable credit; convert one with no sections.
  await backend.sql({
    pg: `update public.course_names set term_policy = 'variable_credit' where normalized_name = 'psychology'`,
    sqlite: `update course_names set term_policy = 'variable_credit' where normalized_name = 'psychology'`,
  })
  const psychology = await section(backend, organizer, { course: 'psychology', teacher: 'Freud', term: 'semester_1', slots: slots('B8') })

  const failures: [Record<string, unknown>, string][] = [
    [enroll(physics, 'semester_1'), 'full_year_course_requires_full_year'],
    [enroll(writing, 'semester_2'), 'semester_course_term_mismatch'],
    [enroll(writing, 'full_year'), 'semester_course_term_mismatch'],
    [enroll(writing, 'semester_1', slots('A3')), 'class_meeting_slots_locked'],
    [enroll(vocational, 'semester_1'), 'course_version_term_mismatch'],
    [enroll(vocational, 'semester_2', slots('A4', 'A5')), 'class_meeting_slots_locked'],
    [enroll(psychology, 'full_year'), 'course_version_term_mismatch'],
    [enroll(wellness, 'semester_1', slots('A6', 'B6')), 'sectioned_attendance_term_mismatch'],
    [enroll(wellness, 'full_year', slots('B6')), 'sectioned_attendance_slots_locked'],
    [enroll(wellness, 'full_year', slots('A6', 'B6')), 'full_year_special_requires_one_day'],
    [enroll(lunch, 'semester_1', slots('A7')), 'lunch_requires_same_period_every_day'],
    [enroll(lunch, 'semester_1', slots('A7', 'B8')), 'lunch_requires_same_period_every_day'],
    [enroll(lunch, 'semester_1', slots('A6', 'B6')), 'lunch_period_does_not_match_section'],
    // A student's own pattern is a double period whenever a day repeats, so it must be consecutive.
    [enroll(lunch, 'semester_1', slots('A7', 'B7', 'A9')), 'double_period_slots_not_consecutive'],
    [enroll(lunch, 'semester_1', slots('A7', 'B7', 'A8')), 'lunch_requires_same_period_every_day'],
  ]
  for (const [args, message] of failures) {
    expect(await me.rpcError('enroll_in_class', args), JSON.stringify(args)).toEqual({ code: '23514', message })
  }
  expect(await me.rpcError('enroll_in_class', enroll(physics, null))).toMatchObject({ code: '23502' })
  expect(await me.rpcError('enroll_in_class', enroll('00000000-0000-4000-8000-00000000ffff', 'full_year')))
    .toEqual({ code: 'P0002', message: 'active_class_not_found' })
  expect(await me.rpcError('enroll_in_class', enroll(physics, 'full_year', [{ day_type: 'C', period_number: 1 }] as unknown as Slot[])))
    .toMatchObject({ code: '22P02' })
  expect(await me.rpcError('enroll_in_class', enroll(physics, 'full_year', { day_type: 'A' } as unknown as Slot[])))
    .toMatchObject({ code: '22023' })

  await me.rpc('enroll_in_class', enroll(physics, 'full_year'))
  await me.rpc('enroll_in_class', enroll(writing, 'semester_1', slots('B3')))
  await me.rpc('enroll_in_class', enroll(vocational, 'semester_2'))
  await me.rpc('enroll_in_class', enroll(psychology, 'semester_1'))
  await me.rpc('enroll_in_class', enroll(wellness, 'full_year', slots('A6')))
  await me.rpc('enroll_in_class', enroll(lunch, 'semester_1', slots('B7', 'A7')))
  expect(await schedule(backend, student)).toEqual([
    'full_year:active:Academic Physics:Curie:A2',
    'full_year:active:Wellness for Life:Well:A6',
    'semester_1:active:Creative Writing:Poe:B3',
    'semester_1:active:Lunch - NAI:N/A:A7,B7',
    'semester_1:active:Psychology:Freud:B8',
    'semester_2:active:Vocational Training 9:Shop:A4,A5,B4,B5',
  ])
  await backend.inspect('history', HISTORY)
})

// Ported from full_year_lunch_semester_enrollments.test.sql.
scenario('a full-year lunch is stored as two semester enrollments', async (backend) => {
  const organizer = await backend.user()
  const student = await backend.user()
  const other = await backend.user()
  const lunch = await section(backend, organizer, { course: 'lunch - nash', teacher: 'Cafe', term: 'semester_1', slots: slots('A7', 'B7') })

  const first = await backend.as(student).rpc<string>('enroll_in_class', enroll(lunch, 'full_year', slots('A7', 'B7')))
  expect(await schedule(backend, student)).toEqual(['semester_1:active:Lunch - NASH:N/A:A7,B7', 'semester_2:active:Lunch - NASH:N/A:A7,B7'])
  expect(await sections(backend, 'lunch - nash')).toEqual(['semester_1:N/A:n/a:active:single:A7,B7', 'semester_2:N/A:n/a:active:single:A7,B7'])
  const rows = await backend.sql<{ academic_term: string }>({
    pg: 'select academic_term::text as academic_term from public.class_enrollments where id = $1',
    sqlite: 'select academic_term from class_enrollments where id = ?',
  }, [first])
  expect(rows[0].academic_term).toBe('semester_1')

  // Choosing Full Year when creating a lunch section does the same, reusing both sections.
  await backend.as(other).rpc('create_class_and_enroll', {
    p_course_name_id: await courseId(backend, 'lunch - nash'), p_new_course_name: '', p_teacher_last_name: 'whoever',
    p_academic_term: 'full_year', p_is_double_period: false, p_meeting_slots: slots('A7', 'B7'), p_confirmed_no_course_match: false,
  })
  expect(await schedule(backend, other)).toEqual(['semester_1:active:Lunch - NASH:N/A:A7,B7', 'semester_2:active:Lunch - NASH:N/A:A7,B7'])

  // Each half is a section creation for the rate limit.
  await backend.inspect('rate limit events', {
    pg: `select user_id, count(*)::int as count from private.rate_limit_events group by user_id order by user_id`,
    sqlite: `select user_id, count(*) as count from rate_limit_events group by user_id order by user_id`,
  })
  await backend.inspect('history', HISTORY)
  await backend.inspect('events', EVENTS)
})

// Ported from lunch_paired_removal.test.sql.
scenario('removing one semester of a same-period lunch removes its pair', async (backend) => {
  const organizer = await backend.user()
  const student = await backend.user()
  const other = await backend.user()
  const naiFall = await section(backend, organizer, { course: 'lunch - nai', teacher: 'N/A', term: 'semester_1', slots: slots('A3', 'B3') })
  const nashSpring = await section(backend, organizer, { course: 'lunch - nash', teacher: 'N/A', term: 'semester_2', slots: slots('A3', 'B3') })
  const naiFallLate = await section(backend, organizer, { course: 'lunch - nai', teacher: 'N/A', term: 'semester_1', slots: slots('A5', 'B5') })
  const nashSpringLate = await section(backend, organizer, { course: 'lunch - nash', teacher: 'N/A', term: 'semester_2', slots: slots('A6', 'B6') })

  const fallEnrollment = await backend.as(student).rpc<string>('enroll_in_class', enroll(naiFall, 'semester_1'))
  await backend.as(student).rpc('enroll_in_class', enroll(nashSpring, 'semester_2'))
  await backend.as(student).rpc('remove_enrollment', { p_enrollment_id: fallEnrollment })
  expect(await schedule(backend, student)).toEqual(['semester_1:inactive:Lunch - NAI:N/A:A3,B3', 'semester_2:inactive:Lunch - NASH:N/A:A3,B3'])

  const otherFall = await backend.as(other).rpc<string>('enroll_in_class', enroll(naiFallLate, 'semester_1'))
  await backend.as(other).rpc('enroll_in_class', enroll(nashSpringLate, 'semester_2'))
  await backend.as(other).rpc('remove_enrollment', { p_enrollment_id: otherFall })
  expect(await schedule(backend, other)).toEqual(['semester_1:inactive:Lunch - NAI:N/A:A5,B5', 'semester_2:active:Lunch - NASH:N/A:A6,B6'])

  await backend.inspect('history', HISTORY)
  await backend.inspect('events', EVENTS)
})

// Ported from meeting_specific_flexible_attendance.test.sql (enrollment parts).
scenario('flexible and sectioned attendance keep per-student patterns', async (backend) => {
  const organizer = await backend.user({ admin: true })
  const [aOnly, bOnly, fall, spring] = [await backend.user(), await backend.user(), await backend.user(), await backend.user()]
  const gym = await section(backend, organizer, { course: 'gym', teacher: 'Coach', term: 'semester_1', slots: slots('A2', 'B2') })

  await backend.as(aOnly).rpc('enroll_in_class', enroll(gym, 'full_year', slots('A2')))
  await backend.as(bOnly).rpc('enroll_in_class', enroll(gym, 'full_year', slots('B2')))
  await backend.as(fall).rpc('enroll_in_class', enroll(gym, 'semester_1', slots('A2', 'B2')))
  await backend.as(spring).rpc('enroll_in_class', enroll(gym, 'semester_2', slots('A2', 'B2')))
  expect(await backend.as(organizer).rpcError('enroll_in_class', enroll(gym, 'semester_1', slots('A2', 'B3'))))
    .toEqual({ code: '23514', message: 'semester_special_requires_same_period' })
  // Flexible sections match on periods only: the same Gym period in another term reuses the section.
  const viaCreate = await backend.as(organizer).rpc<string>('create_class_and_enroll', {
    p_course_name_id: await courseId(backend, 'gym'), p_new_course_name: null, p_teacher_last_name: 'coach',
    p_academic_term: 'full_year', p_is_double_period: false, p_meeting_slots: slots('B2'), p_confirmed_no_course_match: false,
  })
  expect(await sections(backend, 'gym')).toEqual(['semester_1:Coach:coach:active:single:A2,B2'])
  await backend.as(organizer).rpc('remove_enrollment', { p_enrollment_id: viaCreate })

  // Sectioned attendance (Wellness) keeps one section per term and pattern.
  const wellness = await courseId(backend, 'wellness for life')
  const create = (term: string, pattern: Slot[]) => ({
    p_course_name_id: wellness, p_new_course_name: null, p_teacher_last_name: 'Well', p_academic_term: term,
    p_is_double_period: false, p_meeting_slots: pattern, p_confirmed_no_course_match: false,
  })
  await backend.as(aOnly).rpc('create_class_and_enroll', create('full_year', slots('A6')))
  await backend.as(bOnly).rpc('create_class_and_enroll', create('full_year', slots('B6')))
  await backend.as(fall).rpc('create_class_and_enroll', create('semester_1', slots('A6', 'B6')))
  await backend.as(spring).rpc('create_class_and_enroll', create('semester_2', slots('A6', 'B6')))
  await backend.as(organizer).rpc('create_class_and_enroll', create('full_year', slots('A6')))
  expect(await sections(backend, 'wellness for life')).toEqual([
    'full_year:Well:well:active:single:A6',
    'full_year:Well:well:active:single:B6',
    'semester_1:Well:well:active:single:A6,B6',
    'semester_2:Well:well:active:single:A6,B6',
  ])
  expect(await schedule(backend, aOnly)).toEqual(['full_year:active:Gym:Coach:A2', 'full_year:active:Wellness for Life:Well:A6'])
  expect(await schedule(backend, fall)).toEqual(['semester_1:active:Gym:Coach:A2,B2', 'semester_1:active:Wellness for Life:Well:A6,B6'])
  await backend.inspect('events', EVENTS)
})

// Ported from activity_logging_and_class_terms.test.sql (enrollment logging).
scenario('joining, leaving and rejoining a class are logged with class details', async (backend) => {
  const organizer = await backend.user()
  const student = await backend.user({ name: 'Term Student' })
  const physics = await section(backend, organizer, { course: 'academic physics', teacher: 'Curie', term: 'full_year', slots: slots('A2') })
  const gym = await section(backend, organizer, { course: 'gym', teacher: 'Coach', term: 'full_year', slots: slots('B3') })

  const enrollmentId = await backend.as(student).rpc<string>('enroll_in_class', enroll(physics, 'full_year'))
  await backend.as(student).rpc('enroll_in_class', enroll(gym, 'semester_1', slots('A3', 'B3')))
  await backend.as(student).rpc('remove_enrollment', { p_enrollment_id: enrollmentId })
  const rejoined = await backend.as(student).rpc<string>('enroll_in_class', enroll(physics, 'full_year'))
  expect(rejoined).toBe(enrollmentId)

  const events = await backend.inspect<{ event_type: string; metadata: Record<string, unknown> }>('events', EVENTS)
  const joined = events.find((event) => event.event_type === 'user_joined_class' && event.metadata.course_name === 'Academic Physics')
  expect(joined?.metadata).toMatchObject({ course_name: 'Academic Physics', teacher_last_name: 'Curie', meeting_slots: [{ day_type: 'A', period_number: 2 }] })
  expect(events.filter((event) => event.event_type === 'schedule_created')).toHaveLength(2)
  expect(events.some((event) => event.event_type === 'user_left_class')).toBe(true)
  await backend.inspect('history', HISTORY)
})

scenario('only the owner can remove an active enrollment', async (backend) => {
  const organizer = await backend.user()
  const student = await backend.user()
  const other = await backend.user()
  const suspended = await backend.user()
  const physics = await section(backend, organizer, { course: 'academic physics', teacher: 'Curie', term: 'full_year', slots: slots('A2') })
  const enrollmentId = await backend.as(student).rpc<string>('enroll_in_class', enroll(physics, 'full_year'))
  const suspendedEnrollment = await backend.as(suspended).rpc<string>('enroll_in_class', enroll(physics, 'full_year'))
  // A fixture change, not a user action: keep it out of the oracle's activity log, as the port's raw update is.
  await backend.sql({
    pg: `do $$ begin
           perform set_config('app.suppress_event_logs', 'on', true);
           update private.account_moderation set suspended_at = now(), suspension_reason = 'Spam' where user_id = '${suspended.id}';
         end $$`,
    sqlite: `update account_moderation set suspended_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), suspension_reason = 'Spam' where user_id = '${suspended.id}'`,
  })

  const notFound = { code: 'P0002', message: 'active_enrollment_not_found' }
  expect(await backend.as(other).rpcError('remove_enrollment', { p_enrollment_id: enrollmentId })).toEqual(notFound)
  expect(await backend.as(other).rpcError('remove_enrollment', { p_enrollment_id: '00000000-0000-4000-8000-00000000ffff' })).toEqual(notFound)
  expect(await backend.as(other).rpcError('remove_enrollment', { p_enrollment_id: null })).toEqual(notFound)
  expect((await backend.as(other).rpcError('remove_enrollment', { p_enrollment_id: 'not-a-uuid' })).code).toBe('22P02')
  expect(await backend.as(suspended).rpcError('remove_enrollment', { p_enrollment_id: suspendedEnrollment }))
    .toEqual({ code: '42501', message: 'active_account_required' })
  expect(await backend.as(suspended).rpcError('enroll_in_class', enroll(physics, 'full_year')))
    .toEqual({ code: '42501', message: 'active_account_required' })
  expect((await backend.anon.rpcError('remove_enrollment', { p_enrollment_id: enrollmentId })).code).toBe('42501')
  expect((await backend.anon.rpcError('enroll_in_class', enroll(physics, 'full_year'))).code).toBe('42501')
  expect((await backend.service.rpcError('remove_enrollment', { p_enrollment_id: enrollmentId })).code).toBe('42501')

  await backend.as(student).rpc('remove_enrollment', { p_enrollment_id: enrollmentId })
  expect(await backend.as(student).rpcError('remove_enrollment', { p_enrollment_id: enrollmentId })).toEqual(notFound)
  expect(await schedule(backend, student)).toEqual(['full_year:inactive:Academic Physics:Curie:A2'])
  await backend.inspect('history', HISTORY)
  await backend.inspect('events', EVENTS)
})

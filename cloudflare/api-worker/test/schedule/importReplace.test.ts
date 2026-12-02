import { expect } from 'vitest'
import { scenario, type ScenarioBackend, type TestUser } from '../support/scenario'
import { enroll } from '../schedule-engine/fixtures'
import { courseId, EVENTS, HISTORY, schedule, section, sections, slots, type Slot } from './fixtures'

/**
 * `EVENTS`, with the logged class's default slots as a last tiebreaker: one import can create two
 * sections of the same course, teacher and term in one call, and their order must not fall back to
 * random ids.
 */
const IMPORT_EVENTS = {
  pg: `${EVENTS.pg.trimEnd()},
         coalesce((select string_agg(s.day_type::text || s.period_number::text, ',' order by s.day_type, s.period_number)
                   from public.class_meeting_slots s where s.class_id::text = e.target_id), '')`,
  sqlite: `${EVENTS.sqlite.trimEnd()},
         coalesce((select group_concat(x.code, ',') from (select s.day_type || s.period_number as code
                   from class_meeting_slots s where s.class_id = e.target_id order by s.day_type, s.period_number) x), '')`,
}

/** `HISTORY`, with the first slot of the recorded entry as a last tiebreaker, for the same reason. */
const FIRST_SLOT = `coalesce(coalesce(new_value, previous_value) -> 'meeting_slots' -> 0 ->> 'day_type', '')
         || coalesce(coalesce(new_value, previous_value) -> 'meeting_slots' -> 0 ->> 'period_number', '')`
const IMPORT_HISTORY = {
  pg: `${HISTORY.pg.trimEnd()}, ${FIRST_SLOT}`,
  sqlite: `${HISTORY.sqlite.trimEnd()}, ${FIRST_SLOT}`,
}

/**
 * `replace_schedule_from_import`: replacing a whole schedule with reviewed
 * import rows. Ported from schedule_import_replacement.test.sql and the
 * import cases of semester_enrollment_patterns.test.sql, then extended to
 * every validation branch.
 */

type Term = 'full_year' | 'semester_1' | 'semester_2'

interface Row {
  existing_class_id: string | null
  course_name_id: string | null
  teacher_last_name: string | null
  academic_term: string | null
  meeting_slots: unknown
}

function row(courseNameId: string, teacher: string, term: Term, meetingSlots: Slot[], existingClassId: string | null = null): Row {
  return { existing_class_id: existingClassId, course_name_id: courseNameId, teacher_last_name: teacher, academic_term: term, meeting_slots: meetingSlots }
}

function replace(backend: ScenarioBackend, student: TestUser, rows: unknown) {
  return backend.as(student).rpc<{ added_count: number; removed_count: number }[]>('replace_schedule_from_import', { p_rows: rows })
}

function replaceError(backend: ScenarioBackend, student: TestUser, rows: unknown) {
  return backend.as(student).rpcError('replace_schedule_from_import', { p_rows: rows })
}

scenario('an import replaces the schedule, and a rejected import changes nothing', async (backend) => {
  const organizer = await backend.user({ name: 'Olive Organizer' })
  const student = await backend.user({ name: 'Import Student', grade: 11 })
  const acting = await courseId(backend, 'acting')
  const biology = await courseId(backend, 'ap biology')
  const oldClass = await section(backend, organizer, { course: 'ap language', teacher: 'Old', term: 'full_year', slots: slots('A1', 'B1') })
  const newClass = await section(backend, organizer, { course: 'ap biology', teacher: 'Smith', term: 'full_year', slots: slots('A1', 'B1') })
  await enroll(backend, student, oldClass, 'full_year')

  // The chosen existing section replaces the overlapping current enrollment.
  expect(await replace(backend, student, [row(biology, 'Smith', 'full_year', slots('A1', 'B1'), newClass)])).toEqual([{ added_count: 1, removed_count: 1 }])
  expect(await schedule(backend, student)).toEqual(['full_year:active:AP Biology:Smith:A1,B1', 'full_year:inactive:AP Language:Old:A1,B1'])

  // Rows are checked against each other; the sections they would have created roll back too.
  expect(await replaceError(backend, student, [
    row(acting, 'Conflict One', 'semester_1', slots('A2', 'B2')),
    row(acting, 'Conflict Two', 'semester_1', slots('A2', 'B2')),
  ])).toEqual({ code: '23514', message: 'import_schedule_conflict' })
  // A chosen section whose teacher no longer matches is rejected as stale.
  expect(await replaceError(backend, student, [row(biology, 'Wrong Teacher', 'full_year', slots('A1', 'B1'), newClass)]))
    .toEqual({ code: '23514', message: 'import_existing_class_mismatch' })
  // So is one whose pattern no longer matches.
  expect(await replaceError(backend, student, [row(biology, 'Smith', 'full_year', slots('A2', 'B2'), newClass)]))
    .toEqual({ code: '23514', message: 'import_existing_class_mismatch' })
  expect(await replaceError(backend, student, [row(biology, 'Smith', 'semester_1', slots('A1', 'B1'), newClass)]))
    .toEqual({ code: '23514', message: 'import_existing_class_mismatch' })
  expect(await schedule(backend, student)).toEqual(['full_year:active:AP Biology:Smith:A1,B1', 'full_year:inactive:AP Language:Old:A1,B1'])

  // Semester 1 and Semester 2 may share a slot; new sections are created for unknown teachers.
  expect(await replace(backend, student, [
    row(acting, 'Fall', 'semester_1', slots('A3', 'B3')),
    row(acting, 'Spring', 'semester_2', slots('A3', 'B3')),
  ])).toEqual([{ added_count: 2, removed_count: 1 }])
  // The same course in two periods becomes two sections; the teacher is normalized and matched case-insensitively.
  expect(await replace(backend, student, [
    row(biology, '  smith ', 'full_year', slots('A4')),
    row(biology, 'SMITH', 'full_year', slots('B5')),
  ])).toEqual([{ added_count: 2, removed_count: 2 }])

  await schedule(backend, student)
  await sections(backend, 'ap biology')
  await sections(backend, 'ap language')
  await sections(backend, 'acting')
  await backend.inspect('history', IMPORT_HISTORY)
  await backend.inspect('events', IMPORT_EVENTS)

  expect((await backend.anon.rpcError('replace_schedule_from_import', { p_rows: [] })).code).toBe('42501')
  const suspended = await backend.user({ suspended: 'Spam' })
  expect(await replaceError(backend, suspended, [])).toEqual({ code: '42501', message: 'active_account_required' })
})

scenario('import rows are validated before anything is written', async (backend) => {
  const student = await backend.user({ name: 'Import Student', grade: 11 })
  const biology = await courseId(backend, 'ap biology')
  const disabled = await courseId(backend, 'study hall')
  const good = row(biology, 'Kim', 'full_year', slots('A1', 'B1'))
  const invalid = { code: '23514', message: 'invalid_import_schedule' }

  for (const rows of [
    null, [], {}, 'rows', [good, 'x'],
    Array.from({ length: 31 }, (_, index) => row(biology, `Teacher${String.fromCharCode(65 + (index % 26))}`, 'full_year', slots('A1'))),
    [{ ...good, extra: true }],
    [{ course_name_id: biology, teacher_last_name: 'Kim', academic_term: 'full_year', meeting_slots: slots('A1') }],
    [{ ...good, existing_class_id: 'not-a-uuid' }],
    [{ ...good, course_name_id: 'not-a-uuid' }],
    [{ ...good, academic_term: 'quarter_1' }],
  ]) {
    expect(await replaceError(backend, student, rows)).toEqual(invalid)
  }
  // An empty existing id means "no choice".
  expect(await replace(backend, student, [{ ...good, existing_class_id: '' }])).toEqual([{ added_count: 1, removed_count: 0 }])

  expect(await replaceError(backend, student, [{ ...good, meeting_slots: null }]))
    .toEqual({ code: '22023', message: 'cannot call jsonb_to_recordset on a non-array' })
  expect((await replaceError(backend, student, [{ ...good, meeting_slots: [] }])).code).toBe('23514')
  // An unknown day fails its enum cast.
  expect((await replaceError(backend, student, [{ ...good, meeting_slots: [{ day_type: 'C', period_number: 1 }] }])).code).toBe('22P02')
  expect(await replaceError(backend, student, [{ ...good, course_name_id: null }])).toEqual({ code: 'P0002', message: 'active_course_name_not_found' })
  expect(await replaceError(backend, student, [row('11111111-1111-4111-8111-111111111111', 'Kim', 'full_year', slots('A1'))]))
    .toEqual({ code: 'P0002', message: 'active_course_name_not_found' })
  expect(await replaceError(backend, student, [row(disabled, 'N/A', 'full_year', slots('A1'))]))
    .toEqual({ code: 'P0002', message: 'active_course_name_not_found' })
  expect(await replaceError(backend, student, [good, good])).toEqual({ code: '23514', message: 'duplicate_import_class' })

  await schedule(backend, student)
  await sections(backend, 'ap biology')
  await backend.inspect('history', IMPORT_HISTORY)
})

scenario('imported Lunch and flexible-attendance rows reuse matching sections', async (backend) => {
  const organizer = await backend.user({ name: 'Olive Organizer' })
  const twoLunches = await backend.user({ name: 'Two Lunches', grade: 9 })
  const collapsed = await backend.user({ name: 'Collapsed Lunch', grade: 9 })
  const gymStudent = await backend.user({ name: 'Gym Student', grade: 9 })
  const lunch = await courseId(backend, 'lunch - nai')
  const gym = await courseId(backend, 'gym')
  const lunchFive = await section(backend, organizer, { course: 'lunch - nai', teacher: 'N/A', term: 'semester_1', slots: slots('A5', 'B5') })
  const lunchSix = await section(backend, organizer, { course: 'lunch - nai', teacher: 'N/A', term: 'semester_1', slots: slots('A6', 'B6') })
  const gymSection = await section(backend, organizer, { course: 'gym', teacher: 'Morgan', term: 'semester_1', slots: slots('A3', 'B3') })

  // Two lunches in the same semester conflict even at different periods.
  expect(await replaceError(backend, twoLunches, [
    row(lunch, 'N/A', 'semester_1', slots('A5', 'B5'), lunchFive),
    row(lunch, 'N/A', 'semester_1', slots('A6', 'B6'), lunchSix),
  ])).toEqual({ code: '23514', message: 'import_schedule_conflict' })
  // Different semesters at different periods are two entries.
  expect(await replace(backend, twoLunches, [
    row(lunch, 'N/A', 'semester_1', slots('A5', 'B5'), lunchFive),
    row(lunch, 'Anything', 'semester_2', slots('A6', 'B6')),
  ])).toEqual([{ added_count: 2, removed_count: 0 }])

  // Matching Semester 1 and Semester 2 rows collapse into one full-year Lunch.
  expect(await replace(backend, collapsed, [
    row(lunch, 'N/A', 'semester_1', slots('A5', 'B5'), lunchFive),
    row(lunch, 'N/A', 'semester_2', slots('A5', 'B5'), lunchFive),
  ])).toEqual([{ added_count: 1, removed_count: 0 }])
  // A repeated semester is still a duplicate.
  expect(await replaceError(backend, collapsed, [
    row(lunch, 'N/A', 'semester_1', slots('A5', 'B5')),
    row(lunch, 'N/A', 'semester_1', slots('A5', 'B5')),
  ])).toEqual({ code: '23514', message: 'duplicate_import_class' })

  // A full-year, one-day Gym row reuses the semester section that meets in the same period.
  expect(await replace(backend, gymStudent, [row(gym, 'Morgan', 'full_year', slots('A3'))])).toEqual([{ added_count: 1, removed_count: 0 }])
  expect(await replace(backend, gymStudent, [row(gym, 'Morgan', 'full_year', slots('B3'), gymSection)])).toEqual([{ added_count: 1, removed_count: 1 }])
  expect(await replaceError(backend, gymStudent, [row(gym, 'Morgan', 'full_year', slots('B4'), gymSection)]))
    .toEqual({ code: '23514', message: 'import_existing_class_mismatch' })

  await schedule(backend, twoLunches)
  await schedule(backend, collapsed)
  await schedule(backend, gymStudent)
  await sections(backend, 'lunch - nai')
  await sections(backend, 'gym')
  await backend.inspect('history', IMPORT_HISTORY)
})

scenario('replacing a schedule from an import is rate limited', async (backend) => {
  const student = await backend.user({ name: 'Import Student', grade: 11 })
  const biology = await courseId(backend, 'ap biology')
  for (let attempt = 0; attempt < 6; attempt += 1) {
    await replace(backend, student, [row(biology, 'Kim', 'full_year', slots('A1', 'B1'))])
  }
  expect(await replaceError(backend, student, [row(biology, 'Kim', 'full_year', slots('A1', 'B1'))]))
    .toEqual({ code: 'P0001', message: 'rate_limit_exceeded' })
  // Re-importing the same section reactivates the one enrollment row.
  expect(await schedule(backend, student)).toEqual(['full_year:active:AP Biology:Kim:A1,B1'])
  await backend.inspect('history', IMPORT_HISTORY)
})

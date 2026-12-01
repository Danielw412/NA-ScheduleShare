import { expect } from 'vitest'
import { EVENTS, NOBODY } from '../catalog/fixtures'
import { courseId, HISTORY, schedule, section, sections, slots, type Slot } from '../schedule/fixtures'
import { scenario, type ScenarioBackend, type TestUser } from '../support/scenario'
import { AUDIT_LOG } from './helpers'

interface ListedClass {
  class_id: string
  course_name: string
  teacher_last_name: string
  status: string
  is_double_period: boolean
  meeting_slots: Slot[]
  active_enrollment_count: number
  total_enrollment_count: number
  report_count: number
}

const CLASS_TOOLS: Record<string, Record<string, unknown>> = {
  admin_list_classes: {},
  admin_archive_class: { p_class_id: NOBODY, p_reason: 'Unauthorized attempt' },
  admin_delete_class_section: { p_class_id: NOBODY, p_reason: 'Unauthorized attempt' },
  admin_merge_classes: { p_canonical_class_id: NOBODY, p_duplicate_class_id: NOBODY, p_reason: 'Unauthorized attempt' },
  admin_set_enrollment: {
    p_student_id: NOBODY, p_class_id: NOBODY, p_academic_term: 'full_year', p_active: true, p_allow_conflict: false, p_reason: 'Unauthorized attempt',
  },
  admin_update_class: {
    p_class_id: NOBODY, p_course_name_id: NOBODY, p_teacher_last_name: 'Original', p_academic_term: 'full_year', p_is_double_period: false,
    p_meeting_slots: slots('A3', 'B3'), p_reason: 'Unauthorized edit',
  },
}

/** A report against a section (`reports` has no API for arranging this directly). */
async function report(backend: ScenarioBackend, reporter: TestUser, classId: string, snapshot: string | null = null): Promise<void> {
  await backend.sql({
    pg: `insert into public.reports (reporter_id, reported_class_id, reason_category, explanation, reported_course_name_snapshot)
         values ($1, $2, 'duplicate_class', 'Same section', $3)`,
    sqlite: `insert into reports (reporter_id, reported_class_id, reason_category, explanation, reported_course_name_snapshot)
             values (?, ?, 'duplicate_class', 'Same section', ?)`,
  }, [reporter.id, classId, snapshot])
}

const REPORTS = {
  pg: `select case when reported_class_id is null then 'detached' else 'linked' end as target, reported_course_name_snapshot from public.reports order by reported_course_name_snapshot collate "C" nulls first`,
  sqlite: `select case when reported_class_id is null then 'detached' else 'linked' end as target, reported_course_name_snapshot from reports order by reported_course_name_snapshot nulls first`,
}

function enroll(classId: string, term = 'full_year') {
  return { p_class_id: classId, p_academic_term: term }
}

// reporting_and_class_admin.test.sql and course_catalog_and_deletion.test.sql: regular users cannot use the class tools.
scenario('only active administrators can use the class tools', async (backend) => {
  const student = await backend.user()
  const suspendedAdmin = await backend.user({ admin: true, suspended: 'Fixture' })
  for (const [name, args] of Object.entries(CLASS_TOOLS)) {
    for (const caller of [student, suspendedAdmin]) {
      expect(await backend.as(caller).rpcError(name, args)).toEqual({ code: '42501', message: 'administrator_access_required' })
    }
    expect((await backend.anon.rpcError(name, args)).code).toBe('42501')
    expect((await backend.service.rpcError(name, args)).code).toBe('42501')
  }
  await backend.inspect('no audit rows', AUDIT_LOG)
})

scenario('administrators list every section with its slots and usage', async (backend) => {
  const admin = await backend.user({ admin: true })
  const [organizer, alice, bob] = [await backend.user(), await backend.user(), await backend.user()]
  const kim = await section(backend, organizer, { course: 'academic physics', teacher: 'Kim', term: 'full_year', slots: slots('B7', 'A7') })
  const lab = await section(backend, organizer, { course: 'academic chemistry', teacher: 'Lab', term: 'full_year', slots: slots('A8', 'A9', 'B8', 'B9') })
  const poe = await section(backend, organizer, { course: 'creative writing', teacher: 'Poe', term: 'semester_1', slots: slots('B2') })
  await backend.as(alice).rpc('enroll_in_class', enroll(kim))
  await backend.as(bob).rpc('remove_enrollment', { p_enrollment_id: await backend.as(bob).rpc<string>('enroll_in_class', enroll(kim)) })
  await report(backend, alice, kim)
  await report(backend, bob, kim)
  await backend.as(admin).rpc('admin_archive_class', { p_class_id: poe, p_reason: 'Not running' })

  const listed = await backend.as(admin).rpc<ListedClass[]>('admin_list_classes', {})
  expect(listed.map((row) => `${row.course_name}:${row.teacher_last_name}:${row.status}`))
    .toEqual(['Academic Chemistry:Lab:active', 'Academic Physics:Kim:active', 'Creative Writing:Poe:archived'])
  // Three enrollments in Kim's section: Alice (active), Bob (removed) and the organizer's (removed after creating it).
  expect(listed[1]).toMatchObject({
    class_id: kim, is_double_period: false, meeting_slots: slots('A7', 'B7'), active_enrollment_count: 1, total_enrollment_count: 3, report_count: 2,
  })
  expect(listed[0]).toMatchObject({ class_id: lab, is_double_period: true, meeting_slots: slots('A8', 'A9', 'B8', 'B9') })
})

scenario('archiving a section deactivates its active enrollments', async (backend) => {
  const admin = await backend.user({ admin: true })
  const me = backend.as(admin)
  const [organizer, alice, bob, carol] = [await backend.user(), await backend.user(), await backend.user(), await backend.user()]
  const kim = await section(backend, organizer, { course: 'academic physics', teacher: 'Kim', term: 'full_year', slots: slots('A7', 'B7') })
  await backend.as(alice).rpc('enroll_in_class', enroll(kim))
  await backend.as(carol).rpc('enroll_in_class', enroll(kim))
  await backend.as(bob).rpc('remove_enrollment', { p_enrollment_id: await backend.as(bob).rpc<string>('enroll_in_class', enroll(kim)) })

  expect(await me.rpcError('admin_archive_class', { p_class_id: NOBODY, p_reason: 'ab' })).toEqual({ code: 'P0002', message: 'class_not_found' })
  expect(await me.rpcError('admin_archive_class', { p_class_id: null, p_reason: 'Not running' })).toEqual({ code: 'P0002', message: 'class_not_found' })
  expect(await me.rpcError('admin_archive_class', { p_class_id: kim, p_reason: ' ab ' })).toEqual({ code: '23514', message: 'class_archive_reason_required' })
  expect(await me.rpc('admin_archive_class', { p_class_id: kim, p_reason: 'Not running this year' })).toBeNull()
  expect(await sections(backend, 'academic physics')).toEqual(['full_year:Kim:kim:archived:single:A7,B7'])
  expect(await schedule(backend, alice)).toEqual(['full_year:inactive:Academic Physics:Kim:A7,B7'])
  expect(await schedule(backend, bob)).toEqual(['full_year:inactive:Academic Physics:Kim:A7,B7'])
  // Archiving again is allowed and changes nothing but the audit trail.
  expect(await me.rpc('admin_archive_class', { p_class_id: kim, p_reason: 'Archived twice' })).toBeNull()
  // An archived section can no longer be joined.
  expect(await backend.as(alice).rpcError('enroll_in_class', enroll(kim))).toEqual({ code: 'P0002', message: 'active_class_not_found' })

  await backend.inspect('audit', AUDIT_LOG)
  await backend.inspect('history', HISTORY)
  await backend.inspect('events', EVENTS)
})

// course_catalog_and_deletion.test.sql
scenario('permanently deleting a section removes it with its slots and enrollments', async (backend) => {
  const admin = await backend.user({ admin: true })
  const me = backend.as(admin)
  const [organizer, alice, bob] = [await backend.user(), await backend.user(), await backend.user()]
  const morgan = await section(backend, organizer, { course: 'academic physics', teacher: 'Morgan', term: 'full_year', slots: slots('B9') })
  await section(backend, organizer, { course: 'academic physics', teacher: 'De la Cruz', term: 'full_year', slots: slots('A9') })
  const double = await section(backend, organizer, { course: 'academic chemistry', teacher: 'Double Delete', term: 'full_year', slots: slots('A4', 'B3', 'B4') })
  const gym = await section(backend, organizer, { course: 'gym', teacher: 'Coach', term: 'full_year', slots: slots('A5') })
  await backend.as(alice).rpc('enroll_in_class', enroll(morgan))
  await backend.as(alice).rpc('enroll_in_class', enroll(double))
  await backend.as(bob).rpc('remove_enrollment', { p_enrollment_id: await backend.as(bob).rpc<string>('enroll_in_class', enroll(morgan)) })
  await backend.as(bob).rpc('enroll_in_class', { ...enroll(gym), p_meeting_slots: slots('B5') })
  await report(backend, bob, morgan)
  await report(backend, bob, double, 'Kept Snapshot')

  expect(await me.rpcError('admin_delete_class_section', { p_class_id: NOBODY, p_reason: 'ab' })).toEqual({ code: '23514', message: 'class_delete_reason_required' })
  expect(await me.rpcError('admin_delete_class_section', { p_class_id: NOBODY, p_reason: 'Confirmed deletion' })).toEqual({ code: 'P0002', message: 'class_not_found' })
  expect(await me.rpc('admin_delete_class_section', { p_class_id: morgan, p_reason: 'Confirmed permanent deletion test' })).toBeNull()
  expect(await me.rpc('admin_delete_class_section', { p_class_id: double, p_reason: 'Confirmed double-period deletion test' })).toBeNull()
  expect(await me.rpc('admin_delete_class_section', { p_class_id: gym, p_reason: 'Confirmed flexible deletion test' })).toBeNull()
  expect(await me.rpcError('admin_delete_class_section', { p_class_id: morgan, p_reason: 'Deleted twice' })).toEqual({ code: 'P0002', message: 'class_not_found' })

  expect(await sections(backend, 'academic physics')).toEqual(['full_year:De la Cruz:de la cruz:active:single:A9'])
  expect(await sections(backend, 'academic chemistry')).toEqual([])
  expect(await schedule(backend, alice)).toEqual([])
  expect(await schedule(backend, bob)).toEqual([])
  await backend.inspect('reports', REPORTS)
  await backend.inspect('audit', AUDIT_LOG)
  await backend.inspect('history', HISTORY)
  await backend.inspect('events', EVENTS)
})

// privacy.test.sql: an administrator can run the transactional merge.
scenario('administrators merge a duplicate section into another', async (backend) => {
  const admin = await backend.user({ admin: true })
  const me = backend.as(admin)
  const [organizer, alice, bob] = [await backend.user(), await backend.user(), await backend.user()]
  const smith = await section(backend, organizer, { course: 'academic physics', teacher: 'Smith', term: 'full_year', slots: slots('A8', 'B8') })
  const smyth = await section(backend, organizer, { course: 'academic physics', teacher: 'Smyth', term: 'full_year', slots: slots('A8', 'B8') })
  await backend.as(alice).rpc('enroll_in_class', enroll(smith))
  await backend.as(bob).rpc('enroll_in_class', enroll(smyth))
  const merge = (canonical: unknown, duplicate: unknown, reason: unknown = 'Privacy test merge') => ({
    p_canonical_class_id: canonical, p_duplicate_class_id: duplicate, p_reason: reason,
  })

  expect(await me.rpcError('admin_merge_classes', merge(smith, smith))).toEqual({ code: '23514', message: 'merge_requires_two_classes' })
  expect(await me.rpcError('admin_merge_classes', merge(smith, NOBODY))).toEqual({ code: 'P0002', message: 'class_not_found' })
  // No reason is required here.
  expect(await me.rpc('admin_merge_classes', merge(smith, smyth, null))).toBeNull()
  expect(await sections(backend, 'academic physics')).toEqual(['full_year:Smith:smith:active:single:A8,B8'])
  expect(await schedule(backend, alice)).toEqual(['full_year:active:Academic Physics:Smith:A8,B8'])
  expect(await schedule(backend, bob)).toEqual(['full_year:active:Academic Physics:Smith:A8,B8'])

  await backend.inspect('audit', AUDIT_LOG)
  await backend.inspect('history', HISTORY)
  await backend.inspect('events', EVENTS)
})

scenario('administrators enroll a student in a section and remove them', async (backend) => {
  const admin = await backend.user({ admin: true })
  const me = backend.as(admin)
  const [organizer, alice] = [await backend.user(), await backend.user()]
  const kim = await section(backend, organizer, { course: 'academic physics', teacher: 'Kim', term: 'full_year', slots: slots('A1', 'B1') })
  const patel = await section(backend, organizer, { course: 'academic chemistry', teacher: 'Patel', term: 'full_year', slots: slots('A1') })
  const poe = await section(backend, organizer, { course: 'creative writing', teacher: 'Poe', term: 'semester_1', slots: slots('B2') })
  const hugo = await section(backend, organizer, { course: 'creative writing', teacher: 'Hugo', term: 'semester_2', slots: slots('B3') })
  await me.rpc('admin_archive_class', { p_class_id: hugo, p_reason: 'Not running' })
  const set = (student: unknown, classId: unknown, term: unknown, active: unknown, allowConflict: unknown = false, reason: unknown = 'Counselor request') => ({
    p_student_id: student, p_class_id: classId, p_academic_term: term, p_active: active, p_allow_conflict: allowConflict, p_reason: reason,
  })

  expect(await me.rpc('admin_set_enrollment', set(alice.id, kim, 'full_year', true))).toBeNull()
  expect(await me.rpcError('admin_set_enrollment', set(alice.id, patel, 'full_year', true))).toEqual({ code: '23514', message: 'schedule_conflict' })
  // allow_conflict is accepted and ignored, as in the original.
  expect(await me.rpcError('admin_set_enrollment', set(alice.id, patel, 'full_year', true, true))).toEqual({ code: '23514', message: 'schedule_conflict' })
  expect(await me.rpcError('admin_set_enrollment', set(alice.id, poe, 'full_year', true))).toEqual({ code: '23514', message: 'semester_course_term_mismatch' })
  expect(await me.rpcError('admin_set_enrollment', set(alice.id, hugo, 'semester_2', true))).toEqual({ code: 'P0002', message: 'active_class_not_found' })
  expect(await me.rpcError('admin_set_enrollment', set(alice.id, NOBODY, 'full_year', true))).toEqual({ code: 'P0002', message: 'active_class_not_found' })
  expect((await me.rpcError('admin_set_enrollment', set(null, poe, 'semester_1', true))).code).toBe('23502')
  expect(await me.rpc('admin_set_enrollment', set(alice.id, poe, 'semester_1', true, null, null))).toBeNull()
  // Enrolling again reactivates the same enrollment.
  expect(await me.rpc('admin_set_enrollment', set(alice.id, kim, 'full_year', true))).toBeNull()
  expect(await schedule(backend, alice)).toEqual(['full_year:active:Academic Physics:Kim:A1,B1', 'semester_1:active:Creative Writing:Poe:B2'])

  expect(await me.rpc('admin_set_enrollment', set(alice.id, kim, 'full_year', false))).toBeNull()
  expect(await me.rpcError('admin_set_enrollment', set(alice.id, kim, 'full_year', false))).toEqual({ code: 'P0002', message: 'active_enrollment_not_found' })
  expect(await me.rpcError('admin_set_enrollment', set(null, kim, null, false))).toEqual({ code: 'P0002', message: 'active_enrollment_not_found' })
  // Anything but true removes.
  expect(await me.rpc('admin_set_enrollment', set(alice.id, poe, null, null))).toBeNull()
  expect(await schedule(backend, alice)).toEqual(['full_year:inactive:Academic Physics:Kim:A1,B1', 'semester_1:inactive:Creative Writing:Poe:B2'])
  // With Kim's section dropped, the conflicting chemistry section is now allowed.
  expect(await me.rpc('admin_set_enrollment', set(alice.id, patel, 'full_year', true))).toBeNull()

  await backend.inspect('audit', AUDIT_LOG)
  await backend.inspect('history', HISTORY)
  await backend.inspect('events', EVENTS)
})

// reporting_and_class_admin.test.sql and meeting_slot_grid.test.sql
scenario('administrators edit an active section in place', async (backend) => {
  const admin = await backend.user({ admin: true })
  const me = backend.as(admin)
  const [organizer, other, student, erin, dave] = [await backend.user(), await backend.user(), await backend.user(), await backend.user(), await backend.user()]
  const original = await section(backend, organizer, { course: 'academic physics', teacher: 'Original', term: 'full_year', slots: slots('A3', 'B3') })
  const conflict = await section(backend, organizer, { course: 'academic chemistry', teacher: 'Conflict', term: 'full_year', slots: slots('A7') })
  const archived = await section(backend, organizer, { course: 'academic biology', teacher: 'Gone', term: 'full_year', slots: slots('A2') })
  const gym = await section(backend, organizer, { course: 'gym', teacher: 'Coach', term: 'full_year', slots: slots('A5') })
  await me.rpc('admin_archive_class', { p_class_id: archived, p_reason: 'Not running' })
  await backend.as(student).rpc('enroll_in_class', enroll(original))
  await backend.as(student).rpc('enroll_in_class', enroll(conflict))
  await backend.as(erin).rpc('enroll_in_class', { ...enroll(gym), p_meeting_slots: slots('B5') })
  const physics = await courseId(backend, 'academic physics')
  const writing = await courseId(backend, 'creative writing')
  const vocational = await courseId(backend, 'vocational training 10')
  const gymCourse = await courseId(backend, 'gym')
  const disabledLunch = await courseId(backend, 'lunch')
  const edit = (classId: unknown, course: unknown, teacher: unknown, term: unknown, isDouble: unknown, meetingSlots: unknown, reason: unknown = 'Corrected class details') => ({
    p_class_id: classId, p_course_name_id: course, p_teacher_last_name: teacher, p_academic_term: term, p_is_double_period: isDouble,
    p_meeting_slots: meetingSlots, p_reason: reason,
  })
  const fails = async (args: Record<string, unknown>, code: string, message: string) => {
    expect(await me.rpcError('admin_update_class', args)).toEqual({ code, message })
  }

  // Validation order: class, status, course, teacher, reason, slots, term policy, conflicts.
  await fails(edit(NOBODY, NOBODY, 'Smith, Joe', 'full_year', null, [], 'ab'), 'P0002', 'class_not_found')
  await fails(edit(archived, physics, 'Original', 'full_year', false, slots('A3')), '23514', 'only_active_classes_can_be_edited')
  await fails(edit(original, NOBODY, 'Smith, Joe', 'full_year', null, [], 'ab'), 'P0002', 'active_course_name_not_found')
  await fails(edit(original, disabledLunch, 'Original', 'full_year', false, slots('A3')), 'P0002', 'active_course_name_not_found')
  await fails(edit(original, physics, 'Smith, Joe', 'full_year', null, [], 'ab'), '23514', 'invalid_teacher_last_name')
  await fails(edit(original, physics, 'Mr. Original', 'full_year', false, slots('A3')), '23514', 'invalid_teacher_last_name')
  await fails(edit(original, physics, 'Original', 'full_year', null, [], 'ab'), '23514', 'class_edit_reason_required')
  await fails(edit(original, physics, 'Original', 'full_year', null, slots('A3')), '23514', 'double_period_selection_required')
  await fails(edit(original, physics, 'Original', 'full_year', false, []), '23514', 'meeting_slots_required')
  await fails(edit(original, physics, 'Original', 'full_year', false, null), '23514', 'meeting_slots_required')
  await fails(edit(original, physics, 'Original', 'full_year', false, slots('A3', 'A4')), '23514', 'normal_class_multiple_periods')
  await fails(edit(original, physics, 'Original', 'full_year', true, slots('A3', 'B3')), '23514', 'double_period_requires_two_slots')
  await fails(edit(original, physics, 'Original', 'semester_1', false, slots('A3', 'B3')), '23514', 'full_year_course_requires_full_year')
  await fails(edit(original, writing, 'Original', 'full_year', false, slots('A3', 'B3')), '23514', 'half_credit_course_requires_semester')
  await fails(edit(original, physics, 'Original', 'full_year', false, slots('A7', 'B3')), '23514', 'class_edit_schedule_conflict')
  // reporting_and_class_admin.test.sql: an administrator can atomically edit an active class.
  expect(await me.rpc('admin_update_class', edit(original, vocational, 'Joe Updated', 'semester_1', false, slots('A6', 'B6')))).toBeNull()
  expect(await sections(backend, 'vocational training 10')).toEqual(['semester_1:Updated:updated:active:single:A6,B6'])
  expect(await schedule(backend, student)).toEqual(['full_year:active:Academic Chemistry:Conflict:A7', 'semester_1:active:Vocational Training 10:Updated:A6,B6'])
  // Switching to one slot removes the stale extra slot; a conflicting edit is rejected.
  expect(await me.rpc('admin_update_class', edit(original, vocational, 'Updated', 'semester_1', false, slots('A6'), 'Explicit single-slot edit'))).toBeNull()
  await fails(edit(original, vocational, 'Updated', 'semester_1', false, slots('A7', 'B6'), 'Conflicting meeting-slot edit'), '23514', 'class_edit_schedule_conflict')
  const listed = await me.rpc<ListedClass[]>('admin_list_classes', {})
  expect(listed.find((row) => row.class_id === original)).toMatchObject({ meeting_slots: slots('A6'), is_double_period: false })
  // meeting_slot_grid.test.sql: an explicit double-period pattern is stored as is.
  expect(await me.rpc('admin_update_class', edit(original, vocational, 'Updated', 'semester_1', true, slots('A4', 'B3', 'B4'), 'Explicit meeting-slot edit'))).toBeNull()
  expect(await sections(backend, 'vocational training 10')).toEqual(['semester_1:Updated:updated:active:double:A4,B3,B4'])
  expect(await schedule(backend, student)).toEqual(['full_year:active:Academic Chemistry:Conflict:A7', 'semester_1:active:Vocational Training 10:Updated:A4,B3,B4'])

  // A flexible-attendance student keeps their own day and term when the section's default changes.
  expect(await me.rpc('admin_update_class', edit(gym, gymCourse, 'Coach', 'full_year', false, slots('A6'), 'New gym period'))).toBeNull()
  expect(await schedule(backend, erin)).toEqual(['full_year:active:Gym:Coach:B5'])

  // An edit that makes a section identical to an older one folds it into that section.
  const copy = await section(backend, other, { course: 'vocational training 10', teacher: 'Other', term: 'semester_1', slots: slots('A9') })
  await backend.as(dave).rpc('enroll_in_class', enroll(copy, 'semester_1'))
  expect(await me.rpc('admin_update_class', edit(copy, vocational, 'Updated', 'semester_1', true, slots('B4', 'A4', 'B3'), 'Same as the original'))).toBeNull()
  expect(await sections(backend, 'vocational training 10')).toEqual(['semester_1:Updated:updated:active:double:A4,B3,B4'])
  expect(await schedule(backend, dave)).toEqual(['semester_1:active:Vocational Training 10:Updated:A4,B3,B4'])
  expect(await me.rpcError('admin_update_class', edit(copy, vocational, 'Updated', 'semester_1', true, slots('A4', 'B3', 'B4'))))
    .toEqual({ code: 'P0002', message: 'class_not_found' })

  await backend.inspect('audit', AUDIT_LOG)
  await backend.inspect('history', HISTORY)
  await backend.inspect('events', EVENTS)
})

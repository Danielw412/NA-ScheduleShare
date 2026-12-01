import { expect } from 'vitest'
import { scenario, type ScenarioBackend, type TestUser } from '../support/scenario'
import { addClass, enroll, quietly, setClassStatus, sharedClass, type Slot } from '../sharing/fixtures'

const AUDIT_LOG = {
  pg: `select administrator_id, action_type, target_type, target_id, before_values, after_values, reason from public.audit_logs order by created_at`,
  sqlite: `select administrator_id, action_type, target_type, target_id, before_values, after_values, reason from audit_logs order by created_at`,
}

const REPORTS = {
  pg: `select id, reporter_id, reported_user_id, reported_class_id, reason_category::text as reason_category, explanation, status::text as status,
              assigned_admin_id, resolution_notes, (resolved_at is not null)::int as resolved, reported_course_name_snapshot
       from public.reports order by created_at`,
  sqlite: `select id, reporter_id, reported_user_id, reported_class_id, reason_category, explanation, status,
                  assigned_admin_id, resolution_notes, resolved_at is not null as resolved, reported_course_name_snapshot
           from reports order by created_at`,
}

const RATE_LIMITS = {
  pg: `select user_id, action_key, count(*)::int as uses from private.rate_limit_events group by user_id, action_key order by user_id, action_key`,
  sqlite: `select user_id, action_key, count(*) as uses from rate_limit_events group by user_id, action_key order by user_id, action_key`,
}

/** Grants `viewer` access to `owner`'s schedule without logging. */
async function grantAccess(backend: ScenarioBackend, owner: TestUser, viewer: TestUser): Promise<void> {
  await quietly(
    backend,
    [`insert into public.schedule_access_grants (owner_id, viewer_id) values ('${owner.id}', '${viewer.id}')`],
    [`insert into schedule_access_grants (owner_id, viewer_id) values ('${owner.id}', '${viewer.id}')`],
  )
}

/**
 * Gives a new report a known id. Report ids are random per backend, and call
 * labels (which include the arguments) are compared verbatim, so later calls
 * must pass the same id on both backends.
 */
async function pinReportId(backend: ScenarioBackend, reportId: string, fixedId: string): Promise<string> {
  await quietly(backend, [`update public.reports set id = '${fixedId}' where id = '${reportId}'`], [`update reports set id = '${fixedId}' where id = '${reportId}'`])
  return fixedId
}

interface Cast {
  reporter: TestUser
  classmate: TestUser
  hidden: TestUser
  everyone: TestUser
  granted: TestUser
  unfinished: TestUser
  suspended: TestUser
  flexibleApart: TestUser
  flexibleTogether: TestUser
  admin: TestUser
}

/**
 * Jordan Smith shares a class with Alex Morgan (classmates privacy). Others:
 * a private stranger, an "Anyone" student, a private student who granted
 * Jordan access, an unfinished account, a suspended "Anyone" account, and two
 * classmates-privacy students in a flexible-attendance course (one meeting at
 * Jordan's period, one not).
 */
async function cast(backend: ScenarioBackend): Promise<Cast> {
  const reporter = await backend.user({ name: 'Jordan Smith', privacy: 'classmates' })
  const classmate = await backend.user({ name: 'Alex Morgan', privacy: 'classmates' })
  const hidden = await backend.user({ name: 'Hidden Report Target', privacy: 'private', grade: 12 })
  const everyone = await backend.user({ name: 'Sam Everyone', privacy: 'school', grade: 9 })
  const granted = await backend.user({ name: 'Grace Granted', privacy: 'private' })
  const unfinished = await backend.user({ name: 'Una Unfinished', privacy: 'school', onboarded: false, grade: null })
  const suspended = await backend.user({ name: 'Sus Pended', privacy: 'school', suspended: 'Spam' })
  const flexibleApart = await backend.user({ name: 'Flex Apart', privacy: 'classmates' })
  const flexibleTogether = await backend.user({ name: 'Flex Together', privacy: 'classmates' })
  const admin = await backend.user({ name: 'Admin Person', admin: true, grade: 12 })

  await sharedClass(backend, { course: 'Preview Biology', teacher: 'Darwin', slots: [['A', 1], ['B', 1]] }, [reporter.id, classmate.id])
  const flexibleSlots: Slot[] = [['A', 5], ['B', 5]]
  const studyHall = await addClass(backend, { course: 'Open Workshop', teacher: 'Flexible', slots: flexibleSlots, termPolicy: 'flexible_attendance' })
  await enroll(backend, reporter.id, studyHall, flexibleSlots, { slots: [['A', 5]] })
  await enroll(backend, flexibleApart.id, studyHall, flexibleSlots, { slots: [['B', 5]] })
  await enroll(backend, flexibleTogether.id, studyHall, flexibleSlots, { slots: [['A', 5]] })
  await grantAccess(backend, granted, reporter)
  return { reporter, classmate, hidden, everyone, granted, unfinished, suspended, flexibleApart, flexibleTogether, admin }
}

const names = (rows: { full_name: string }[]) => rows.map((row) => row.full_name)

scenario('the report selector only offers students the reporter may see', async (backend) => {
  const people = await cast(backend)
  const { reporter, classmate, hidden, admin } = people
  const search = (args: Record<string, unknown>, who: TestUser = reporter) => backend.as(who).rpc<{ full_name: string }[]>('search_reportable_users', args)

  expect(await search({})).toEqual([
    { student_id: classmate.id, full_name: 'Alex Morgan', grade: 10 },
    { student_id: people.flexibleTogether.id, full_name: 'Flex Together', grade: 10 },
    { student_id: people.granted.id, full_name: 'Grace Granted', grade: 10 },
    { student_id: people.everyone.id, full_name: 'Sam Everyone', grade: 9 },
  ])
  expect(names(await search({ p_query: 'Alex Morgan', p_user_id: null, p_limit: 20 }))).toEqual(['Alex Morgan'])
  expect(await search({ p_query: 'Hidden Report Target', p_user_id: null, p_limit: 20 })).toEqual([])
  expect(await search({ p_query: '  ALEX   morgan ' })).toHaveLength(1)
  // LIKE wildcards in the query stay wildcards; a trailing backslash escapes the closing wildcard.
  expect(names(await search({ p_query: 'a_e' }))).toEqual(['Alex Morgan', 'Grace Granted'])
  expect(names(await search({ p_query: 'x_m' }))).toEqual(['Alex Morgan'])
  expect(names(await search({ p_query: '%' }))).toHaveLength(4)
  expect(await search({ p_query: 'alex\\' })).toEqual([])
  // Punctuation that is special in regular expressions is ordinary text in a name search.
  for (const query of ['mary-jane', "o'neil", 'a.b', 'x+y', '(alex', '[alex]', 'alex|sam', 'alex^', 'al{2}', '$']) {
    expect(await search({ p_query: query })).toEqual([])
  }
  expect(names(await search({ p_query: 'alex-morgan'.replace('-', ' ') }))).toEqual(['Alex Morgan'])
  // Lookup by id ignores the name query but keeps every visibility rule.
  expect(names(await search({ p_query: 'nobody', p_user_id: classmate.id }))).toEqual(['Alex Morgan'])
  expect(await search({ p_user_id: hidden.id })).toEqual([])
  expect(await search({ p_user_id: reporter.id })).toEqual([])
  expect(await search({ p_user_id: people.unfinished.id })).toEqual([])
  expect(await search({ p_user_id: people.suspended.id })).toEqual([])
  expect(await search({ p_user_id: people.flexibleApart.id })).toEqual([])
  // Limits are clamped to 1..50; NULL means 1.
  expect(await search({ p_limit: 1 })).toHaveLength(1)
  expect(await search({ p_limit: 0 })).toHaveLength(1)
  expect(await search({ p_limit: -5 })).toHaveLength(1)
  expect(await search({ p_limit: null })).toHaveLength(1)
  expect(await search({ p_limit: 500 })).toHaveLength(4)

  // Administrators see every active, onboarded student.
  expect(names(await search({}, admin))).toEqual([
    'Alex Morgan', 'Flex Apart', 'Flex Together', 'Grace Granted', 'Hidden Report Target', 'Jordan Smith', 'Sam Everyone',
  ])

  expect((await backend.anon.rpcError('search_reportable_users', {})).code).toBe('42501')
  expect(await backend.as(people.suspended).rpcError('search_reportable_users', {})).toMatchObject({ code: '42501', message: 'active_account_required' })
  expect((await backend.as(reporter).rpcError('search_reportable_users', { p_user_id: 'nope' })).code).toBe('22P02')
})

scenario('students file reports about visible students and active classes', async (backend) => {
  const people = await cast(backend)
  const { reporter, classmate, hidden, admin } = people
  const loner = await backend.user({ name: 'Lonely Student', privacy: 'school' })
  const archived = await sharedClass(backend, { course: 'Old Chemistry', teacher: 'Curie', slots: [['A', 4]] }, [reporter.id])
  await setClassStatus(backend, archived.classId, 'archived')
  const chemistry = await addClass(backend, { course: 'Active Chemistry', teacher: 'Lavoisier', slots: [['A', 6]] })
  const report = (who: TestUser, args: Record<string, unknown>) => backend.as(who).rpc<string>('create_report', args)
  const refuse = (who: TestUser, args: Record<string, unknown>) => backend.as(who).rpcError('create_report', args)

  const userReport = await report(reporter, {
    p_reason_category: 'suspicious_user',
    p_explanation: '  Full report explanation visible to administrators.  ',
    p_reported_user_id: classmate.id,
    p_reported_class_id: null,
  })
  expect(userReport).toMatch(/^[0-9a-f-]{36}$/)
  await report(reporter, { p_reason_category: 'inappropriate_name', p_reported_user_id: people.granted.id })
  await report(reporter, { p_reason_category: 'incorrect_class_information', p_explanation: '   ', p_reported_class_id: chemistry.classId })
  await report(reporter, { p_reason_category: 'other' })
  // Administrators may report any account, even a suspended one, and any active class without a schedule.
  await report(admin, { p_reason_category: 'suspicious_user', p_reported_user_id: people.suspended.id })
  await report(admin, { p_reason_category: 'duplicate_class', p_reported_class_id: chemistry.classId })

  expect(await refuse(reporter, { p_reason_category: 'suspicious_user', p_explanation: 'Missing user', p_reported_user_id: '93000000-0000-4000-8000-000000000099' }))
    .toMatchObject({ code: 'P0002', message: 'reported_user_not_found' })
  for (const target of [hidden, people.unfinished, people.suspended, people.flexibleApart]) {
    expect(await refuse(reporter, { p_reason_category: 'suspicious_user', p_reported_user_id: target.id })).toMatchObject({ code: 'P0002', message: 'reported_user_not_found' })
  }
  expect(await refuse(reporter, { p_reason_category: 'suspicious_user', p_explanation: 'Self report', p_reported_user_id: reporter.id }))
    .toMatchObject({ code: '23514', message: 'cannot_report_self' })
  expect(await refuse(reporter, { p_reason_category: 'suspicious_user', p_reported_user_id: classmate.id, p_reported_class_id: chemistry.classId }))
    .toMatchObject({ code: '23514', message: 'single_report_target_required' })
  expect(await refuse(reporter, { p_reason_category: 'duplicate_class', p_reported_class_id: archived.classId })).toMatchObject({ code: 'P0002', message: 'reported_class_not_found' })
  expect(await refuse(reporter, { p_reason_category: 'duplicate_class', p_reported_class_id: '93000000-0000-4000-8000-000000000098' }))
    .toMatchObject({ code: 'P0002', message: 'reported_class_not_found' })
  // Without any active enrollment a student cannot report classes.
  expect(await refuse(loner, { p_reason_category: 'duplicate_class', p_reported_class_id: chemistry.classId })).toMatchObject({ code: 'P0002', message: 'reported_class_not_found' })
  expect(await refuse(reporter, { p_reason_category: 'other', p_explanation: 'x'.repeat(2001) })).toMatchObject({ code: '22001', message: 'report_explanation_too_long' })
  // A target is required unless the reason is "other" (table constraint).
  expect((await refuse(reporter, { p_reason_category: 'suspicious_user' })).code).toBe('23514')
  expect((await refuse(reporter, { p_reason_category: 'spam' })).code).toBe('22P02')
  expect((await refuse(reporter, { p_reason_category: null })).code).toBe('23502')
  expect((await backend.as(reporter).rpcError('create_report', {})).code).toBe('PGRST202')
  expect((await backend.anon.rpcError('create_report', { p_reason_category: 'other' })).code).toBe('42501')
  expect(await refuse(people.suspended, { p_reason_category: 'other' })).toMatchObject({ code: '42501', message: 'active_account_required' })

  const rows = await backend.inspect<{ explanation: string | null }>('reports', REPORTS)
  expect(rows.map((row) => row.explanation)).toEqual(['Full report explanation visible to administrators.', null, null, null, null, null])
  // Failed attempts roll back and consume no quota.
  await backend.inspect('rate limits', RATE_LIMITS)
})

scenario('a student may file ten reports a day', async (backend) => {
  const student = await backend.user()
  for (let index = 0; index < 10; index += 1) await backend.as(student).rpc('create_report', { p_reason_category: 'other', p_explanation: `Report ${index}` })
  expect(await backend.as(student).rpcError('create_report', { p_reason_category: 'other' })).toMatchObject({ code: 'P0001', message: 'rate_limit_exceeded' })
  // Reports older than a day no longer count.
  await backend.sql({
    pg: `update private.rate_limit_events set created_at = now() - interval '25 hours' where user_id = $1`,
    sqlite: `update rate_limit_events set created_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-25 hours') where user_id = ?`,
  }, [student.id])
  await backend.as(student).rpc('create_report', { p_reason_category: 'other' })
  await backend.inspect('rate limits', RATE_LIMITS)
})

scenario('administrators list and resolve reports with an audit trail', async (backend) => {
  const people = await cast(backend)
  const { reporter, classmate, admin } = people
  const chemistry = await addClass(backend, { course: 'Active Chemistry', teacher: 'Lavoisier', slots: [['A', 6]] })
  // A report kept only a course-name snapshot (its class was deleted before).
  await quietly(
    backend,
    [`insert into public.reports (reporter_id, reason_category, reported_course_name_snapshot, created_at) values ('${classmate.id}', 'duplicate_class', 'Deleted Course', now() - interval '1 hour')`],
    [`insert into reports (id, reporter_id, reason_category, reported_course_name_snapshot, created_at) values ('6f000000-0000-4000-8000-000000000001', '${classmate.id}', 'duplicate_class', 'Deleted Course', strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-1 hours'))`],
  )
  const userReport = await pinReportId(backend, await backend.as(reporter).rpc<string>('create_report', {
    p_reason_category: 'suspicious_user', p_explanation: 'Full report explanation visible to administrators.', p_reported_user_id: classmate.id,
  }), '6f000000-0000-4000-8000-000000000002')
  const classReport = await pinReportId(
    backend,
    await backend.as(reporter).rpc<string>('create_report', { p_reason_category: 'incorrect_class_information', p_reported_class_id: chemistry.classId }),
    '6f000000-0000-4000-8000-000000000003',
  )

  expect(await backend.as(reporter).rpcError('admin_list_reports')).toMatchObject({ code: '42501', message: 'administrator_access_required' })
  expect((await backend.anon.rpcError('admin_list_reports')).code).toBe('42501')
  const listed = await backend.as(admin).rpc<Record<string, unknown>[]>('admin_list_reports')
  expect(listed.map((row) => [row.reason_category, row.reporter_name, row.reported_user_name, row.reported_course_name, row.status])).toEqual([
    ['incorrect_class_information', 'Jordan Smith', null, 'Active Chemistry', 'open'],
    ['suspicious_user', 'Jordan Smith', 'Alex Morgan', null, 'open'],
    ['duplicate_class', 'Alex Morgan', null, 'Deleted Course', 'open'],
  ])
  expect(listed[1].explanation).toBe('Full report explanation visible to administrators.')

  const resolve = (who: TestUser, args: Record<string, unknown>) => backend.as(who).rpcError('admin_resolve_report', args)
  expect(await resolve(reporter, { p_report_id: userReport, p_status: 'resolved', p_resolution_notes: 'Handled it' }))
    .toMatchObject({ code: '42501', message: 'administrator_access_required' })
  expect((await backend.anon.rpcError('admin_resolve_report', { p_report_id: userReport, p_status: 'resolved', p_resolution_notes: 'Handled it' })).code).toBe('42501')
  for (const status of ['open', 'in_review']) {
    expect(await resolve(admin, { p_report_id: userReport, p_status: status, p_resolution_notes: 'Handled it' })).toMatchObject({ code: '23514', message: 'final_report_status_required' })
  }
  for (const notes of ['  ab  ', '', null]) {
    expect(await resolve(admin, { p_report_id: userReport, p_status: 'resolved', p_resolution_notes: notes })).toMatchObject({ code: '23514', message: 'resolution_notes_required' })
  }
  expect(await resolve(admin, { p_report_id: '93000000-0000-4000-8000-000000000097', p_status: 'resolved', p_resolution_notes: 'Handled it' }))
    .toMatchObject({ code: 'P0002', message: 'report_not_found' })
  expect(await resolve(admin, { p_report_id: null, p_status: 'resolved', p_resolution_notes: 'Handled it' })).toMatchObject({ code: 'P0002', message: 'report_not_found' })
  // A NULL status is not caught by the function and fails the column constraint.
  expect((await resolve(admin, { p_report_id: userReport, p_status: null, p_resolution_notes: 'Handled it' })).code).toBe('23502')
  expect((await resolve(admin, { p_report_id: userReport, p_status: 'resolved', p_resolution_notes: 'n'.repeat(4001) })).code).toBe('23514')
  expect((await resolve(admin, { p_report_id: userReport, p_status: 'closed', p_resolution_notes: 'Handled it' })).code).toBe('22P02')

  expect(await backend.as(admin).rpc('admin_resolve_report', { p_report_id: userReport, p_status: 'resolved', p_resolution_notes: '  Spoke with the student.  ' })).toBeNull()
  await backend.as(admin).rpc('admin_resolve_report', { p_report_id: classReport, p_status: 'dismissed', p_resolution_notes: 'Class details are correct' })
  // A closed report can be resolved again; each change is audited.
  await backend.as(admin).rpc('admin_resolve_report', { p_report_id: classReport, p_status: 'resolved', p_resolution_notes: 'Fixed after all' })

  const after = await backend.as(admin).rpc<Record<string, unknown>[]>('admin_list_reports')
  expect(after.map((row) => [row.status, row.assigned_admin_name, row.resolution_notes, row.resolved_at === null])).toEqual([
    ['resolved', 'Admin Person', 'Fixed after all', false],
    ['resolved', 'Admin Person', '  Spoke with the student.  ', false],
    ['open', null, null, true],
  ])

  await backend.inspect('reports', REPORTS)
  const audits = await backend.inspect<{ action_type: string; reason: string }>('audit log', AUDIT_LOG)
  expect(audits.map((audit) => [audit.action_type, audit.reason])).toEqual([
    ['report_resolved', 'Spoke with the student.'],
    ['report_resolved', 'Class details are correct'],
    ['report_resolved', 'Fixed after all'],
  ])
  await backend.inspect('admin events', {
    pg: `select event_type, log_category, actor_user_id, target_type, target_id, result, metadata from public.event_logs where log_category = 'admin' order by created_at`,
    sqlite: `select event_type, log_category, actor_user_id, target_type, target_id, result, metadata from event_logs where log_category = 'admin' order by created_at`,
  })
})

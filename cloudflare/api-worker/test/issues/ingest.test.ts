import { expect } from 'vitest'
import { jsonbSize } from '../../src/domain/issues/jsonb'
import { scenario } from '../support/scenario'
import {
  AFFECTED_USERS, EVENTS, ISSUES, ISSUE_EVENT_LOG, WINDOWS, eventId, report, setBudget, startOfFreshMinute,
  type EventRow, type IssueRow,
} from './support'

// Ported from supabase/tests/database/app_issue_tracking.test.sql, plus the
// validation, sanitization and budget branches of the ingestion functions.

scenario('a student and a guest report browser errors: grouping, release tracking and sanitizing', async (backend) => {
  const student = await backend.user()

  await backend.as(student).rpc('report_app_issue', {
    p_event: {
      event_id: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa1',
      fingerprint: 'web-test-fingerprint-1',
      level: 'error',
      message: 'TypeError: Cannot read properties of undefined',
      culprit: 'render (assets/HomePage.js)',
      exception_type: 'TypeError',
      stacktrace: [{ function: 'render', filename: 'assets/HomePage.js', lineno: 1, colno: 2, in_app: true, secret: 'drop me' }],
      breadcrumbs: [{ timestamp: 1, category: 'navigation', message: '/ to /schedule', level: 'info', data: { token: 'should-be-removed', status: 200 } }],
      tags: { boundary: 'route', 'bad key!': 'dropped' },
      context: { route: '/schedule', release: 'abc123', environment: 'production', email: 'student@example.com' },
    },
  })
  // A repeat of the same problem, a retry of the same event, a malformed report and an informational one.
  await backend.as(student).rpc('report_app_issue', { p_event: report('web-test-fingerprint-1', 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa2', { message: 'TypeError: Cannot read properties of undefined', context: { release: 'abc124' } }) })
  await backend.as(student).rpc('report_app_issue', { p_event: report('web-test-fingerprint-1', 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa2', { message: 'TypeError: Cannot read properties of undefined' }) })
  await backend.as(student).rpc('report_app_issue', { p_event: { fingerprint: 'x', level: 'error', message: 'bad' } })
  await backend.as(student).rpc('report_app_issue', { p_event: { event_id: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb1', fingerprint: 'web-info-only', level: 'info', message: 'not an issue' } })
  // Guests can report; their events carry no account.
  expect(await backend.anon.rpc('report_app_issue', { p_event: { event_id: 'ccccccccccccccccccccccccccccccc1', fingerprint: 'web-guest-problem', level: 'warning', message: 'Guest import failed' } })).toBeNull()

  const issues = await backend.inspect<IssueRow>('issues', ISSUES)
  expect(issues.map((issue) => issue.fingerprint)).toEqual(['web-guest-problem', 'web-test-fingerprint-1'])
  expect(issues[1]).toMatchObject({
    source: 'web', level: 'error', title: 'TypeError: Cannot read properties of undefined', culprit: 'render (assets/HomePage.js)',
    status: 'open', event_count: 2, user_count: 1, first_release: 'abc123', last_release: 'abc124', environment: 'production',
  })
  expect(issues[0]).toMatchObject({ level: 'warning', user_count: 0, event_count: 1 })

  const events = await backend.inspect<EventRow>('events', EVENTS)
  expect(events.map((event) => event.event_id)).toEqual(['aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa1', 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa2', 'ccccccccccccccccccccccccccccccc1'])
  expect(events[0].stacktrace).toEqual([{ function: 'render', filename: 'assets/HomePage.js', lineno: 1, colno: 2, in_app: true }])
  expect(events[0].breadcrumbs).toEqual([{ timestamp: 1, category: 'navigation', message: '/ to /schedule', level: 'info', data: { status: 200 } }])
  expect(events[0].tags).toEqual({ boundary: 'route' })
  expect(events[0].context).toEqual({ route: '/schedule', release: 'abc123', environment: 'production' })
  expect(events[0].user_id).toBe(student.id)
  expect(events[1]).toMatchObject({ stacktrace: [], breadcrumbs: [], tags: {}, context: { release: 'abc124' }, exception_type: null })
  expect(events[2].user_id).toBeNull()

  expect(await backend.inspect('affected accounts', AFFECTED_USERS)).toEqual([{ fingerprint: 'web-test-fingerprint-1', user_id: student.id }])
  // Browser issues are never written to the event log.
  expect(await backend.inspect('event log', ISSUE_EVENT_LOG)).toEqual([])
})

scenario('one account can add at most ten browser events per minute', async (backend) => {
  const student = await backend.user()
  await startOfFreshMinute()
  for (let index = 1; index <= 14; index += 1) {
    await backend.as(student).rpc('report_app_issue', { p_event: report('web-rate-limited', eventId(`d${index.toString(16)}`), { message: 'Repeated failure' }) })
  }
  const issues = await backend.inspect<IssueRow>('issues', ISSUES)
  expect(issues[0]).toMatchObject({ fingerprint: 'web-rate-limited', event_count: 10 })
  // Every attempt counts against the account; only accepted ones reach the shared budgets.
  const windows = await backend.inspect<{ scope: string; event_count: number }>('budget windows', WINDOWS)
  expect(windows).toEqual([
    { scope: 'new_issue:web', event_count: 1 },
    { scope: `user:${student.id}`, event_count: 14 },
    { scope: 'web', event_count: 10 },
    { scope: 'web:signed_in:day', event_count: 10 },
  ])
})

scenario('browser budgets: anonymous minute, daily ceilings, hourly total and new issues', async (backend) => {
  const student = await backend.user()
  const other = await backend.user()

  // Shared anonymous minute budget.
  await setBudget(backend, 'anonymous', 'minute', 30)
  await backend.anon.rpc('report_app_issue', { p_event: report('web-anonymous-minute', eventId('a1')) })
  // Anonymous daily ceiling.
  await setBudget(backend, 'anonymous', 'minute', 0)
  await setBudget(backend, 'web:anonymous:day', 'day', 500)
  await backend.anon.rpc('report_app_issue', { p_event: report('web-anonymous-day', eventId('a2')) })
  // Signed-in daily ceiling.
  await setBudget(backend, 'web:signed_in:day', 'day', 1500)
  await backend.as(student).rpc('report_app_issue', { p_event: report('web-signed-in-day', eventId('a3')) })
  // Hourly ceiling for all browser reports.
  await setBudget(backend, 'web:signed_in:day', 'day', 0)
  await setBudget(backend, 'web', 'hour', 300)
  await backend.as(other).rpc('report_app_issue', { p_event: report('web-hourly-total', eventId('a4')) })
  expect(await backend.inspect('issues', ISSUES)).toEqual([])

  // New browser issues stop at their hourly budget, but known issues still count events.
  await setBudget(backend, 'web', 'hour', 0)
  await backend.as(student).rpc('report_app_issue', { p_event: report('web-known-issue', eventId('b1')) })
  await setBudget(backend, 'new_issue:web', 'hour', 1000)
  await backend.as(student).rpc('report_app_issue', { p_event: report('web-over-budget', eventId('b2')) })
  await backend.as(other).rpc('report_app_issue', { p_event: report('web-known-issue', eventId('b3')) })
  // Server reports have their own new-issue budget.
  const created = await backend.service.rpc<string | null>('service_report_app_issue', { p_event: report('fn-server-crash-1', eventId('b4'), { message: 'Error: real edge crash' }), p_source: 'edge_function' })
  expect(created).toEqual(expect.any(String))

  const issues = await backend.inspect<IssueRow>('issues after budgets', ISSUES)
  expect(issues.map((issue) => [issue.fingerprint, issue.event_count, issue.user_count])).toEqual([
    ['fn-server-crash-1', 1, 0],
    ['web-known-issue', 2, 2],
  ])
  await backend.inspect('budget windows', WINDOWS)
})

scenario('suspended accounts cannot report and consume no budget', async (backend) => {
  const suspended = await backend.user({ suspended: 'Spam' })
  await backend.as(suspended).rpc('report_app_issue', { p_event: report('web-from-suspended', eventId('e1')) })
  expect(await backend.inspect('issues', ISSUES)).toEqual([])
  expect(await backend.inspect('budget windows', WINDOWS)).toEqual([])
})

scenario('reports above the size limit are dropped: browser 6144 bytes, server 16384 bytes', async (backend) => {
  const student = await backend.user()
  // Unknown top-level keys are not stored but count towards the size limit.
  const sized = (fingerprint: string, id: string, bytes: number): Record<string, unknown> => {
    const base = report(fingerprint, id, { padding: '' })
    return { ...base, padding: 'x'.repeat(bytes - jsonbSize(base)) }
  }
  const atLimit = sized('web-at-limit', eventId('f1'), 6144)
  const overLimit = sized('web-over-limit', eventId('f2'), 6145)
  expect([jsonbSize(atLimit), jsonbSize(overLimit)]).toEqual([6144, 6145])
  await backend.as(student).rpc('report_app_issue', { p_event: atLimit })
  await backend.as(student).rpc('report_app_issue', { p_event: overLimit })
  // The pgTAP case: a large blob in the context.
  await backend.anon.rpc('report_app_issue', { p_event: report('web-oversized', eventId('f3'), { message: 'Too big', context: { extra: { blob: 'x'.repeat(7000) } } }) })

  expect(await backend.service.rpc('service_report_app_issue', { p_event: sized('fn-at-limit', eventId('f4'), 16384), p_source: 'worker' })).toEqual(expect.any(String))
  expect(await backend.service.rpc('service_report_app_issue', { p_event: sized('fn-over-limit', eventId('f5'), 16385), p_source: 'worker' })).toBeNull()

  // Breadcrumb data is kept up to 1024 bytes, context extra up to 4096 bytes.
  const data = (bytes: number) => ({ blob: 'y'.repeat(bytes - jsonbSize({ blob: '' })) })
  const extra = (bytes: number) => ({ blob: 'z'.repeat(bytes - jsonbSize({ blob: '' })) })
  await backend.service.rpc('service_report_app_issue', {
    p_source: 'worker',
    p_event: report('fn-nested-limits', eventId('f6'), {
      breadcrumbs: [{ message: 'kept', data: data(1024) }, { message: 'dropped', data: data(1025) }],
      context: { extra: extra(4096) },
    }),
  })
  await backend.service.rpc('service_report_app_issue', { p_source: 'worker', p_event: report('fn-nested-limits', eventId('f7'), { context: { extra: extra(4097) } }) })

  const issues = await backend.inspect<IssueRow>('issues', ISSUES)
  expect(issues.map((issue) => issue.fingerprint)).toEqual(['fn-at-limit', 'fn-nested-limits', 'web-at-limit'])
  const events = await backend.inspect<EventRow>('events', EVENTS)
  const nested = events.filter((event) => event.fingerprint === 'fn-nested-limits')
  expect(nested[0].breadcrumbs.map((crumb) => Object.keys(crumb).sort())).toEqual([['data', 'message'], ['message']])
  expect(nested[0].context).toHaveProperty('extra')
  expect(nested[1].context).toEqual({})
})

scenario('malformed reports are dropped and text fields are normalized', async (backend) => {
  const send = (event: unknown) => backend.service.rpc<string | null>('service_report_app_issue', { p_event: event, p_source: 'edge_function' })

  // Not an object, or required fields missing or invalid.
  for (const event of [null, [], 'text', 42, report('fn-missing-id', ''), report('short', eventId('1')), report('fn-bad-level', eventId('2'), { level: 'info' }),
    report('fn-bad-level', eventId('3'), { level: { value: 'error' } }), report('fn-bad-id', 'not-hex-not-hex-not-hex-not-hex!'),
    report('fn-blank-message', eventId('4'), { message: ' \n\t ' }), report('fn bad fingerprint', eventId('5')), report('fn-short-id', 'abc')]) {
    expect(await send(event)).toBeNull()
  }

  // Normalized: case, truncation, control characters, numbers and booleans as text.
  await send(report('FN-Upper-Case', 'ABCDEF0123456789ABCDEF0123456789', { level: 'FATAL' }))
  await send(report('fn-Kelvin-sign', eventId('6')))
  await send(report('fn-long-id', `${'1'.repeat(32)}ffff`))
  await send(report('fn-numeric-message', eventId('7'), { message: 1.5e-7, culprit: 1e21, exception_type: true }))
  await send(report('fn-control-chars', eventId('8'), { message: '\u0085 Line1\n\n\tLine2\u007f​ ', culprit: '  spaced  ' }))
  await send(report(`fn-${'f'.repeat(80)}`, eventId('9'), { message: `${'m'.repeat(298)}😀😀${'n'.repeat(300)}`, level: ' error' }))
  await send(report('fn-padded-level', eventId('a'), { level: 'error ' }))

  const issues = await backend.inspect<IssueRow>('issues', ISSUES)
  expect(issues.map((issue) => issue.fingerprint)).toEqual([
    'fn-control-chars', `fn-${'f'.repeat(61)}`, 'fn-kelvin-sign', 'fn-long-id', 'fn-numeric-message', 'fn-padded-level', 'fn-upper-case',
  ])
  expect(issues.find((issue) => issue.fingerprint === 'fn-upper-case')?.level).toBe('fatal')
  expect(issues.find((issue) => issue.fingerprint === 'fn-numeric-message')).toMatchObject({ title: '0.00000015', culprit: '1000000000000000000000' })
  expect(issues.find((issue) => issue.fingerprint === 'fn-control-chars')).toMatchObject({ title: 'Line1 Line2 ​', culprit: 'spaced' })
  const long = issues.find((issue) => issue.fingerprint.startsWith('fn-ff'))
  expect(long?.title).toBe(`${'m'.repeat(298)}😀😀`)

  const events = await backend.inspect<EventRow>('events', EVENTS)
  expect(events.map((event) => event.event_id)).toContain('abcdef0123456789abcdef0123456789')
  expect(events.map((event) => event.event_id)).toContain('1'.repeat(32))
  expect(events.find((event) => event.fingerprint === 'fn-numeric-message')?.exception_type).toBe('true')
  expect(events.find((event) => event.fingerprint.startsWith('fn-ff'))?.message).toBe(`${'m'.repeat(298)}😀😀${'n'.repeat(200)}`)
})

scenario('stack frames, breadcrumbs, tags and context are bounded and allowlisted', async (backend) => {
  const frames: unknown[] = []
  for (let index = 0; index < 35; index += 1) {
    frames.push(index === 2 ? 'not a frame' : index === 4 ? null : {
      function: `fn${index}`, filename: index === 0 ? 'f'.repeat(250) : `file${index}.js`, lineno: index === 1 ? '12' : index,
      colno: index === 3 ? null : 1.5, in_app: index === 5 ? 'yes' : index % 2 === 0, vars: { secret: 1 },
    })
  }
  const crumbs: unknown[] = []
  for (let index = 0; index < 25; index += 1) {
    crumbs.push(index === 10 ? [1] : {
      timestamp: index === 11 ? '2026-01-01' : 1732612345678.5 + index,
      category: `category-${'c'.repeat(50)}`,
      message: `crumb ${index}`,
      level: index === 12 ? 'information-level' : 'info',
      data: index === 13 ? 'not an object' : { token: 'secret', password: 'x', nested: { url: 'https://example.test', kept: null, ok: [null, { url: 1, n: null }] }, status: index },
      extra_key: 'dropped',
    })
  }
  const tags: Record<string, unknown> = {
    'z-last': 'z', 'bad key!': 'x', [`k${'x'.repeat(40)}`]: 'too long key', empty: '   ', object: { a: 1 }, number: 42, bool: false,
    long: 'v'.repeat(200), 'a.b:c-d_e': 'punctuation', Upper: 'upper case sorts first',
  }
  for (let index = 0; index < 16; index += 1) tags[`tag${String(index).padStart(2, '0')}`] = `value ${index}`
  const context = {
    route: `/r/${'r'.repeat(300)}`, release: 'r'.repeat(70), environment: 'e'.repeat(40), viewport: '1920x1080 at 2x density', user_agent: 'Mozilla/5.0',
    request_id: 12345, function: 'schedule-import', job_id: 'job-1', email: 'someone@example.com', user: { id: 'x' },
    extra: { token: 'secret', attempt: 2, nested: { prompt: 'drop', keep: 'yes', gone: null }, list: [null, 1, { image: 'x', note: 'ok' }] },
  }
  await backend.service.rpc('service_report_app_issue', {
    p_source: 'schedule_engine',
    p_event: report('engine-sanitized', eventId('51'), { stacktrace: frames, breadcrumbs: crumbs, tags, context }),
  })
  // Non-container values are ignored.
  await backend.service.rpc('service_report_app_issue', {
    p_source: 'schedule_engine',
    p_event: report('engine-sanitized', eventId('52'), { stacktrace: { 0: {} }, breadcrumbs: 'none', tags: ['a'], context: 'route' }),
  })

  const events = await backend.inspect<EventRow>('events', EVENTS)
  const [full, empty] = events
  expect(full.stacktrace).toHaveLength(28)
  expect(full.stacktrace[0]).toEqual({ function: 'fn0', filename: 'f'.repeat(200), lineno: 0, colno: 1.5, in_app: true })
  expect(full.stacktrace[1]).toEqual({ function: 'fn1', filename: 'file1.js', colno: 1.5, in_app: false })
  expect(full.breadcrumbs).toHaveLength(20)
  expect(full.breadcrumbs[0]).toMatchObject({ message: 'crumb 4' })
  expect(full.breadcrumbs[19]).toMatchObject({ message: 'crumb 24', timestamp: 1732612345678.5 + 24, data: { status: 24, nested: { ok: [null, {}] } } })
  expect(Object.keys(full.tags)).toHaveLength(20)
  expect(full.tags).toMatchObject({ Upper: 'upper case sorts first', 'a.b:c-d_e': 'punctuation', number: '42', bool: 'false', long: 'v'.repeat(120) })
  expect(full.tags).not.toHaveProperty('z-last')
  expect(full.context).toEqual({
    route: `/r/${'r'.repeat(197)}`, release: 'r'.repeat(64), environment: 'e'.repeat(32), viewport: '1920x1080 at 2x dens', user_agent: 'Mozilla/5.0',
    request_id: '12345', function: 'schedule-import', job_id: 'job-1',
    extra: { attempt: 2, nested: { keep: 'yes' }, list: [null, 1, { note: 'ok' }] },
  })
  expect(empty).toMatchObject({ stacktrace: [], breadcrumbs: [], tags: {}, context: {} })
})

scenario('repeat events: affected accounts, level escalation, regressions and sample retention', async (backend) => {
  const ada = await backend.user()
  const grace = await backend.user()
  const admin = await backend.user({ admin: true })

  await backend.as(ada).rpc('report_app_issue', { p_event: report('web-shared-problem', eventId('100'), { level: 'warning', context: { release: 'r1' } }) })
  await backend.as(grace).rpc('report_app_issue', { p_event: report('web-shared-problem', eventId('101'), { level: 'warning' }) })
  await backend.as(ada).rpc('report_app_issue', { p_event: report('web-shared-problem', eventId('102'), { level: 'error' }) })
  await backend.anon.rpc('report_app_issue', { p_event: report('web-shared-problem', eventId('103'), { level: 'warning', context: { release: 'r2' } }) })
  let issues = await backend.inspect<IssueRow>('after repeats', ISSUES)
  expect(issues[0]).toMatchObject({ level: 'error', event_count: 4, user_count: 2, first_release: 'r1', last_release: 'r2' })

  const [listed] = await backend.as(admin).rpc<{ id: string }[]>('admin_list_app_issues', { p_status: 'open' })
  await backend.as(admin).rpc('admin_update_app_issue_status', { p_issue_id: listed.id, p_status: 'resolved' })
  issues = await backend.inspect<IssueRow>('resolved', ISSUES)
  expect(issues[0]).toMatchObject({ status: 'resolved', resolved: 1, resolved_by: admin.id, regressed: 0 })

  // The same problem again reopens it as a regression; fatal escalates the level.
  await backend.as(grace).rpc('report_app_issue', { p_event: report('web-shared-problem', eventId('104'), { level: 'fatal' }) })
  issues = await backend.inspect<IssueRow>('regressed', ISSUES)
  expect(issues[0]).toMatchObject({ status: 'open', resolved: 0, resolved_by: null, regressed: 1, level: 'fatal', event_count: 5, user_count: 2 })

  // An ignored issue stays ignored; an error does not lower a fatal level.
  await backend.as(admin).rpc('admin_update_app_issue_status', { p_issue_id: listed.id, p_status: 'ignored' })
  await backend.as(ada).rpc('report_app_issue', { p_event: report('web-shared-problem', eventId('105'), { level: 'error' }) })
  issues = await backend.inspect<IssueRow>('ignored', ISSUES)
  expect(issues[0]).toMatchObject({ status: 'ignored', level: 'fatal', regressed: 0, event_count: 6 })
  await backend.inspect('affected accounts', AFFECTED_USERS)

  // Only the 25 most recent sample events are kept per issue; the count keeps growing.
  for (let index = 0; index < 27; index += 1) {
    await backend.service.rpc('service_report_app_issue', { p_event: report('fn-sampled', eventId(`2${String(index).padStart(2, '0')}`)), p_source: 'worker' })
  }
  issues = await backend.inspect<IssueRow>('sampled', ISSUES)
  expect(issues.find((issue) => issue.fingerprint === 'fn-sampled')?.event_count).toBe(27)
  const kept = (await backend.inspect<EventRow>('events', EVENTS)).filter((event) => event.fingerprint === 'fn-sampled').map((event) => event.event_id)
  expect(kept).toHaveLength(25)
  expect(kept).not.toContain(eventId('200'))
  expect(kept).not.toContain(eventId('201'))
  expect(kept).toContain(eventId('202'))

  // An event id that already exists elsewhere: the new issue is created but the event is not stored again.
  const duplicate = await backend.service.rpc<string>('service_report_app_issue', { p_event: report('fn-duplicate-event', eventId('226')), p_source: 'worker' })
  expect(duplicate).toEqual(expect.any(String))
  issues = await backend.inspect<IssueRow>('duplicate event id', ISSUES)
  expect(issues.find((issue) => issue.fingerprint === 'fn-duplicate-event')).toMatchObject({ event_count: 0 })
  // Retrying a stored event returns its issue.
  expect(await backend.service.rpc('service_report_app_issue', { p_event: report('fn-sampled', eventId('226')), p_source: 'worker' })).toEqual(expect.any(String))

  const log = await backend.inspect<{ event_type: string; metadata: unknown; result: string }>('event log', ISSUE_EVENT_LOG)
  expect(log.filter((row) => row.event_type === 'app_issue_created')).toEqual([
    expect.objectContaining({ log_category: 'admin', actor_user_id: null, target_type: 'app_issue', result: 'error', metadata: { source: 'worker', fingerprint: 'fn-sampled' } }),
  ])
})

scenario('the server entry point: roles, sources, accounts and budget', async (backend) => {
  const student = await backend.user()

  expect((await backend.anon.rpcError('service_report_app_issue', { p_event: report('fn-anon', eventId('1')), p_source: 'worker' })).code).toBe('42501')
  expect((await backend.as(student).rpcError('service_report_app_issue', { p_event: report('fn-student', eventId('1')), p_source: 'worker' })).code).toBe('42501')
  expect(await backend.service.rpcError('service_report_app_issue', { p_event: report('fn-web', eventId('1')), p_source: 'web' })).toMatchObject({ code: '22023', message: 'invalid_issue_source' })
  expect((await backend.service.rpcError('service_report_app_issue', { p_event: report('fn-null-source', eventId('1')), p_source: null })).code).toBe('23502')
  expect((await backend.service.rpcError('service_report_app_issue', { p_event: report('fn-bad-user', eventId('1')), p_source: 'worker', p_user_id: 'not-a-uuid' })).code).toBe('22P02')
  expect((await backend.service.rpcError('service_report_app_issue', { p_event: report('fn-no-source', eventId('1')) })).code).toBe('PGRST202')

  // A known account is recorded; an unknown one is dropped from the event.
  await backend.service.rpc('service_report_app_issue', { p_event: report('fn-with-user', eventId('2')), p_source: 'edge_function', p_user_id: student.id })
  await backend.service.rpc('service_report_app_issue', { p_event: report('fn-with-user', eventId('3')), p_source: 'edge_function', p_user_id: '00000000-0000-4000-8000-0000000000ff' })
  await backend.service.rpc('service_report_app_issue', { p_event: null, p_source: 'edge_function' })

  // Each server source has a per-minute budget; new server issues have an hourly one.
  await setBudget(backend, 'service:schedule_engine', 'minute', 120)
  expect(await backend.service.rpc('service_report_app_issue', { p_event: report('fn-engine-flood', eventId('4')), p_source: 'schedule_engine' })).toBeNull()
  await setBudget(backend, 'new_issue:server', 'hour', 60)
  expect(await backend.service.rpc('service_report_app_issue', { p_event: report('fn-new-over-budget', eventId('5')), p_source: 'worker' })).toBeNull()
  expect(await backend.service.rpc('service_report_app_issue', { p_event: report('fn-with-user', eventId('6')), p_source: 'worker' })).toEqual(expect.any(String))

  const issues = await backend.inspect<IssueRow>('issues', ISSUES)
  expect(issues).toEqual([expect.objectContaining({ fingerprint: 'fn-with-user', source: 'edge_function', event_count: 3, user_count: 1 })])
  const events = await backend.inspect<EventRow>('events', EVENTS)
  expect(events.map((event) => event.user_id)).toEqual([student.id, null, null])
  await backend.inspect('event log', ISSUE_EVENT_LOG)
})

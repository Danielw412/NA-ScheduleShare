import { expect } from 'vitest'
import { scenario } from '../support/scenario'
import {
  AFFECTED_USERS, EVENTS, ISSUES, ISSUE_EVENT_LOG, WINDOWS, backdate, eventId, pruneAppIssues, report,
  type EventRow, type IssueRow,
} from './support'

// Administrator triage and retention of the issue store
// (supabase/tests/database/app_issue_tracking.test.sql, second half).

interface Summary {
  id: string
  fingerprint: string
  title: string
  status: string
  event_count: number
  total_count: number
}

const MISSING_ISSUE = '00000000-0000-4000-8000-00000000abcd'

async function seedIssues(backend: Parameters<Parameters<typeof scenario>[1]>[0]): Promise<void> {
  const send = (fingerprint: string, id: string, extra: Record<string, unknown> = {}) =>
    backend.service.rpc('service_report_app_issue', { p_event: report(fingerprint, id, extra), p_source: 'edge_function' })
  await send('fn-import-timeout', eventId('a1'), { message: 'Import timed out after 30s', culprit: 'scheduleImport (index.ts)' })
  await send('fn-share-render', eventId('b1'), { message: 'Share image render failed: 100% CPU', culprit: 'renderShareImage' })
  await send('fn-delete-account', eventId('c1'), { message: 'ÄRGER: account deletion failed', culprit: null })
  await send('fn-import-timeout', 'a1b2c3d4e5f60718293a4b5c6d7e8f90', { message: 'Import timed out after 31s' })
}

scenario('administrators list, search and page through issues', async (backend) => {
  const admin = await backend.user({ admin: true })
  await seedIssues(backend)
  const list = (args: Record<string, unknown>) => backend.as(admin).rpc<Summary[]>('admin_list_app_issues', args)

  const open = await list({})
  expect(open.map((issue) => issue.fingerprint)).toEqual(['fn-import-timeout', 'fn-delete-account', 'fn-share-render'])
  expect(open[0]).toMatchObject({ event_count: 2, total_count: 3, title: 'Import timed out after 30s' })

  // Search: case-insensitive substring of title or culprit, or the exact fingerprint.
  expect((await list({ p_search: '  TIMED out ' })).map((issue) => issue.fingerprint)).toEqual(['fn-import-timeout'])
  expect((await list({ p_search: 'ärger' })).map((issue) => issue.fingerprint)).toEqual(['fn-delete-account'])
  expect((await list({ p_search: 'RENDERSHARE' })).map((issue) => issue.fingerprint)).toEqual(['fn-share-render'])
  expect((await list({ p_search: 'FN-SHARE-RENDER' })).map((issue) => issue.fingerprint)).toEqual(['fn-share-render'])
  expect(await list({ p_search: 'fn-share' })).toEqual([])
  // LIKE wildcards in the search text keep their meaning.
  expect((await list({ p_search: '%' })).length).toBe(3)
  expect((await list({ p_search: 'import_timed' })).map((issue) => issue.fingerprint)).toEqual(['fn-import-timeout'])
  expect((await list({ p_search: 'import__timed' })).length).toBe(0)
  expect((await list({ p_search: 'import t_med' })).map((issue) => issue.fingerprint)).toEqual(['fn-import-timeout'])
  expect((await list({ p_search: '100\\%' })).map((issue) => issue.fingerprint)).toEqual(['fn-share-render'])
  expect((await list({ p_search: '   ' })).length).toBe(3)
  expect((await list({ p_search: `${'x'.repeat(100)}Import` })).length).toBe(0)

  // Paging: limit is clamped to 1..100 and offset to 0 or more; the total ignores paging.
  const paged = await list({ p_limit: 1, p_offset: 1 })
  expect(paged.map((issue) => [issue.fingerprint, issue.total_count])).toEqual([['fn-delete-account', 3]])
  expect((await list({ p_limit: 0 })).length).toBe(1)
  expect((await list({ p_limit: 1000, p_offset: -5 })).length).toBe(3)
  expect(await list({ p_offset: 10 })).toEqual([])
  expect((await list({ p_limit: null, p_offset: null })).length).toBe(3)

  // Status filter.
  await backend.as(admin).rpc('admin_update_app_issue_status', { p_issue_id: open[1].id, p_status: 'resolved' })
  await backend.as(admin).rpc('admin_update_app_issue_status', { p_issue_id: open[2].id, p_status: 'ignored' })
  expect((await list({ p_status: 'open' })).map((issue) => issue.fingerprint)).toEqual(['fn-import-timeout'])
  expect((await list({ p_status: 'resolved' })).map((issue) => issue.fingerprint)).toEqual(['fn-delete-account'])
  expect((await list({ p_status: 'ignored' })).map((issue) => issue.fingerprint)).toEqual(['fn-share-render'])
  expect((await list({ p_status: 'all', p_limit: 2 })).map((issue) => [issue.status, issue.total_count])).toEqual([['open', 3], ['resolved', 3]])
  expect(await list({ p_status: null })).toEqual([])
  expect(await backend.as(admin).rpcError('admin_list_app_issues', { p_status: 'closed' })).toMatchObject({ code: '22023', message: 'invalid_issue_status' })
  expect((await backend.as(admin).rpcError('admin_list_app_issues', { p_limit: 'many' })).code).toBe('22P02')
})

scenario('issue details, error references and status changes', async (backend) => {
  const admin = await backend.user({ admin: true })
  const elevated = await backend.user({ admin: true, superAdmin: true })
  const student = await backend.user()
  await backend.as(student).rpc('report_app_issue', { p_event: report('web-detail-issue', eventId('d1'), { stacktrace: [{ function: 'f', lineno: 3 }], tags: { area: 'home' }, context: { route: '/' } }) })
  await backend.anon.rpc('report_app_issue', { p_event: report('web-detail-issue', eventId('d2'), { level: 'fatal', message: 'Second failure' }) })
  await seedIssues(backend)
  const [issue] = await backend.as(admin).rpc<Summary[]>('admin_list_app_issues', { p_search: 'web-detail-issue' })

  // Details include the issue and its most recent sample events, newest first.
  const detail = await backend.as(admin).rpc<{ events: { event_id: string; user_id: string | null }[]; level: string }>('admin_get_app_issue', { p_issue_id: issue.id })
  expect(detail.level).toBe('fatal')
  expect(detail).not.toHaveProperty('resolved_by')
  expect(detail.events.map((event) => event.event_id)).toEqual([eventId('d2'), eventId('d1')])
  // Account ids are shown to elevated administrators only.
  expect(detail.events.map((event) => event.user_id)).toEqual([null, null])
  const elevatedDetail = await backend.as(elevated).rpc<{ events: { user_id: string | null }[] }>('admin_get_app_issue', { p_issue_id: issue.id })
  expect(elevatedDetail.events.map((event) => event.user_id)).toEqual([null, student.id])
  expect(await backend.as(admin).rpcError('admin_get_app_issue', { p_issue_id: MISSING_ISSUE })).toMatchObject({ code: 'P0002', message: 'app_issue_not_found' })
  expect((await backend.as(admin).rpcError('admin_get_app_issue', { p_issue_id: 'nope' })).code).toBe('22P02')
  expect(await backend.as(admin).rpcError('admin_get_app_issue', { p_issue_id: null })).toMatchObject({ code: 'P0002' })

  // At most ten sample events are returned.
  for (let index = 0; index < 12; index += 1) {
    await backend.service.rpc('service_report_app_issue', { p_event: report('fn-many-events', eventId(`e${index.toString(16)}`)), p_source: 'worker' })
  }
  const [many] = await backend.as(admin).rpc<Summary[]>('admin_list_app_issues', { p_search: 'fn-many-events' })
  const manyDetail = await backend.as(admin).rpc<{ events: { event_id: string }[] }>('admin_get_app_issue', { p_issue_id: many.id })
  expect(manyDetail.events.map((event) => event.event_id)).toEqual(Array.from({ length: 10 }, (_, index) => eventId(`e${(11 - index).toString(16)}`)))

  // Error references are event id prefixes of 8 to 32 hex digits.
  const find = (reference: unknown) => backend.as(admin).rpc<string | null>('admin_find_app_issue_by_reference', { p_reference: reference })
  expect(await find('  A1B2C3D4  ')).toEqual(expect.any(String))
  expect(await find('a1b2c3d4e5f60718293a4b5c6d7e8f90')).toEqual(await find('a1b2c3d4'))
  expect(await find(eventId('d2').slice(0, 31))).toBe(issue.id)
  expect(await find('ffffffff')).toBeNull()
  for (const bad of ['a1b2c3d', 'zzzzzzzz', null, '', 'a1b2c3d4e5f60718293a4b5c6d7e8f901', 'a1b2c3d4%']) {
    expect(await backend.as(admin).rpcError('admin_find_app_issue_by_reference', { p_reference: bad })).toMatchObject({ code: '22023', message: 'invalid_error_reference' })
  }

  // Status changes.
  const update = (status: unknown, issueId: unknown = issue.id) => backend.as(admin).rpc('admin_update_app_issue_status', { p_issue_id: issueId, p_status: status })
  await update('resolved')
  let rows = await backend.inspect<IssueRow>('resolved', ISSUES)
  expect(rows.find((row) => row.fingerprint === 'web-detail-issue')).toMatchObject({ status: 'resolved', resolved: 1, resolved_by: admin.id })
  await backend.anon.rpc('report_app_issue', { p_event: report('web-detail-issue', eventId('d3')) })
  rows = await backend.inspect<IssueRow>('regressed', ISSUES)
  expect(rows.find((row) => row.fingerprint === 'web-detail-issue')).toMatchObject({ status: 'open', resolved: 0, regressed: 1 })
  // Reopening keeps the regression marker; ignoring clears it.
  await update('open')
  rows = await backend.inspect<IssueRow>('reopened', ISSUES)
  expect(rows.find((row) => row.fingerprint === 'web-detail-issue')).toMatchObject({ status: 'open', regressed: 1 })
  await update('ignored')
  rows = await backend.inspect<IssueRow>('ignored', ISSUES)
  expect(rows.find((row) => row.fingerprint === 'web-detail-issue')).toMatchObject({ status: 'ignored', regressed: 0, resolved: 0, resolved_by: null })

  expect(await backend.as(admin).rpcError('admin_update_app_issue_status', { p_issue_id: issue.id, p_status: 'all' })).toMatchObject({ code: '22023', message: 'invalid_issue_status' })
  expect(await backend.as(admin).rpcError('admin_update_app_issue_status', { p_issue_id: MISSING_ISSUE, p_status: 'open' })).toMatchObject({ code: 'P0002', message: 'app_issue_not_found' })
  expect(await backend.as(admin).rpcError('admin_update_app_issue_status', { p_issue_id: MISSING_ISSUE, p_status: null })).toMatchObject({ code: 'P0002' })
  expect((await backend.as(admin).rpcError('admin_update_app_issue_status', { p_issue_id: issue.id, p_status: null })).code).toBe('23502')

  const log = await backend.inspect<{ event_type: string; result: string; metadata: unknown; actor_user_id: string }>('event log', ISSUE_EVENT_LOG)
  expect(log.filter((row) => row.event_type === 'app_issue_status_changed').map((row) => [row.result, row.metadata, row.actor_user_id])).toEqual([
    ['resolved', { previous_status: 'open' }, admin.id],
    ['open', { previous_status: 'open' }, admin.id],
    ['ignored', { previous_status: 'open' }, admin.id],
  ])
})

scenario('administrators delete issues with their events and affected accounts', async (backend) => {
  const admin = await backend.user({ admin: true })
  const student = await backend.user()
  await backend.as(student).rpc('report_app_issue', { p_event: report('web-to-delete', eventId('1')) })
  await backend.as(student).rpc('report_app_issue', { p_event: report('web-to-keep', eventId('2')) })
  const issues = await backend.as(admin).rpc<Summary[]>('admin_list_app_issues', { p_search: 'web-to-delete' })

  await backend.as(admin).rpc('admin_delete_app_issue', { p_issue_id: issues[0].id })
  expect((await backend.inspect<IssueRow>('issues', ISSUES)).map((row) => row.fingerprint)).toEqual(['web-to-keep'])
  expect((await backend.inspect<EventRow>('events', EVENTS)).map((row) => row.event_id)).toEqual([eventId('2')])
  expect(await backend.inspect('affected accounts', AFFECTED_USERS)).toEqual([{ fingerprint: 'web-to-keep', user_id: student.id }])

  expect(await backend.as(admin).rpcError('admin_delete_app_issue', { p_issue_id: issues[0].id })).toMatchObject({ code: 'P0002', message: 'app_issue_not_found' })
  expect(await backend.as(admin).rpcError('admin_delete_app_issue', { p_issue_id: null })).toMatchObject({ code: 'P0002' })
  const log = await backend.inspect('event log', ISSUE_EVENT_LOG)
  expect(log).toEqual([expect.objectContaining({ event_type: 'app_issue_deleted', log_category: 'admin', actor_user_id: admin.id, target_type: 'app_issue', target_id: issues[0].id, result: 'deleted', metadata: {} })])
})

scenario('pausing ingestion stops browser and server reports', async (backend) => {
  const admin = await backend.user({ admin: true })
  const student = await backend.user()

  const before = await backend.as(admin).rpc<{ ingest_enabled: boolean }[]>('admin_get_app_issue_settings')
  expect(before).toEqual([{ ingest_enabled: true, updated_at: expect.any(String) }])
  await backend.as(admin).rpc('admin_set_app_issue_ingest', { p_enabled: false })
  expect(await backend.as(admin).rpc('admin_get_app_issue_settings')).toEqual([{ ingest_enabled: false, updated_at: expect.any(String) }])

  await backend.as(student).rpc('report_app_issue', { p_event: report('web-while-paused', eventId('e1'), { message: 'Should not be stored' }) })
  expect(await backend.service.rpc('service_report_app_issue', { p_event: report('fn-while-paused', eventId('e2')), p_source: 'worker' })).toBeNull()
  expect(await backend.inspect('issues while paused', ISSUES)).toEqual([])
  // Budgets are still consumed while paused.
  await backend.inspect('budget windows', WINDOWS)

  await backend.as(admin).rpc('admin_set_app_issue_ingest', { p_enabled: true })
  await backend.as(student).rpc('report_app_issue', { p_event: report('web-after-pause', eventId('e3')) })
  expect((await backend.inspect<IssueRow>('issues after resume', ISSUES)).map((row) => row.fingerprint)).toEqual(['web-after-pause'])

  expect(await backend.as(admin).rpcError('admin_set_app_issue_ingest', { p_enabled: null })).toMatchObject({ code: '22023', message: 'invalid_issue_setting' })
  expect((await backend.as(admin).rpcError('admin_set_app_issue_ingest', { p_enabled: 'perhaps' })).code).toBe('22P02')
  const settings = await backend.inspect('settings row', {
    pg: `select ingest_enabled::int as ingest_enabled, updated_by from private.app_issue_settings`,
    sqlite: `select ingest_enabled, updated_by from app_issue_settings`,
  })
  expect(settings).toEqual([{ ingest_enabled: 1, updated_by: admin.id }])
  const log = await backend.inspect<{ event_type: string; result: string }>('event log', ISSUE_EVENT_LOG)
  expect(log.map((row) => [row.event_type, row.result])).toEqual([['app_issue_ingest_changed', 'disabled'], ['app_issue_ingest_changed', 'enabled']])
  expect(log[0]).toMatchObject({ target_type: 'app_issue_settings', target_id: 'ingest', actor_user_id: admin.id, metadata: {} })
})

scenario('only active administrators can triage', async (backend) => {
  const student = await backend.user()
  const suspendedAdmin = await backend.user({ admin: true, suspended: 'Compromised' })
  await backend.as(student).rpc('report_app_issue', { p_event: report('web-triage-target', eventId('1')) })
  const issueId = (await backend.sql<{ id: string }>({ pg: 'select id::text as id from private.app_issues', sqlite: 'select id from app_issues' }))[0].id

  const calls: [string, Record<string, unknown>][] = [
    ['admin_list_app_issues', { p_status: 'open', p_search: null, p_limit: 50, p_offset: 0 }],
    ['admin_get_app_issue', { p_issue_id: issueId }],
    ['admin_find_app_issue_by_reference', { p_reference: 'zz' }],
    ['admin_update_app_issue_status', { p_issue_id: issueId, p_status: 'resolved' }],
    ['admin_delete_app_issue', { p_issue_id: issueId }],
    ['admin_get_app_issue_settings', {}],
    ['admin_set_app_issue_ingest', { p_enabled: false }],
  ]
  for (const [name, args] of calls) {
    expect(await backend.as(student).rpcError(name, args)).toMatchObject({ code: '42501', message: 'administrator_access_required' })
    expect(await backend.as(suspendedAdmin).rpcError(name, args)).toMatchObject({ code: '42501', message: 'administrator_access_required' })
    expect((await backend.anon.rpcError(name, args)).code).toBe('42501')
  }
  // The admin check comes before argument validation in the body.
  expect(await backend.as(student).rpcError('admin_list_app_issues', { p_status: 'closed' })).toMatchObject({ message: 'administrator_access_required' })
  expect(await backend.as(student).rpcError('admin_set_app_issue_ingest', { p_enabled: null })).toMatchObject({ message: 'administrator_access_required' })
  // Retention is not reachable over the public API.
  expect((await backend.as(student).rpcError('prune_app_issues')).code).toMatch(/^(PGRST202|42501)$/)
  expect((await backend.inspect<IssueRow>('issues unchanged', ISSUES))[0]).toMatchObject({ status: 'open' })
  expect(await backend.inspect('event log', ISSUE_EVENT_LOG)).toEqual([])
})

scenario('retention prunes old events, stale issues and old budget windows', async (backend) => {
  const student = await backend.user()
  await backend.anon.rpc('report_app_issue', { p_event: report('web-anonymous-old', eventId('1')) })
  await backend.anon.rpc('report_app_issue', { p_event: report('web-anonymous-old', eventId('2')) })
  await backend.as(student).rpc('report_app_issue', { p_event: report('web-signed-in-old', eventId('3')) })
  await backend.service.rpc('service_report_app_issue', { p_event: report('fn-server-old', eventId('4')), p_source: 'worker' })
  await backend.service.rpc('service_report_app_issue', { p_event: report('fn-server-old', eventId('5')), p_source: 'worker' })
  await backend.service.rpc('service_report_app_issue', { p_event: report('fn-stale-issue', eventId('6')), p_source: 'worker', p_user_id: student.id })

  // Anonymous browser events: kept 7 days. Signed-in and server events: kept 30 days.
  await backdate(backend, 'app_issue_events', 'created_at', 'event_id', eventId('1'), 8)
  await backdate(backend, 'app_issue_events', 'created_at', 'event_id', eventId('3'), 8)
  await backdate(backend, 'app_issue_events', 'created_at', 'event_id', eventId('4'), 8)
  await backdate(backend, 'app_issue_events', 'created_at', 'event_id', eventId('5'), 31)
  // Issues not seen for 90 days are deleted with their events and affected accounts.
  await backdate(backend, 'app_issues', 'last_seen_at', 'fingerprint', 'fn-stale-issue', 91)
  await backdate(backend, 'app_issues', 'last_seen_at', 'fingerprint', 'fn-server-old', 89)
  // Budget windows: kept 2 days.
  await backend.sql({
    pg: `insert into private.app_issue_ingest_windows (window_start, scope, event_count)
         values (now() - interval '3 days', 'old-window', 5), (now() - interval '1 day', 'recent-window', 5)`,
    sqlite: `insert into app_issue_ingest_windows (window_start, scope, event_count)
             values (strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-3 days'), 'old-window', 5), (strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-1 days'), 'recent-window', 5)`,
  })

  await pruneAppIssues(backend)

  expect((await backend.inspect<EventRow>('events', EVENTS)).map((row) => row.event_id)).toEqual([eventId('2'), eventId('3'), eventId('4')])
  const issues = await backend.inspect<IssueRow>('issues', ISSUES)
  expect(issues.map((row) => [row.fingerprint, row.event_count])).toEqual([['fn-server-old', 2], ['web-anonymous-old', 2], ['web-signed-in-old', 1]])
  expect(await backend.inspect('affected accounts', AFFECTED_USERS)).toEqual([{ fingerprint: 'web-signed-in-old', user_id: student.id }])
  const windows = await backend.inspect<{ scope: string }>('budget windows', WINDOWS)
  expect(windows.map((row) => row.scope)).toContain('recent-window')
  expect(windows.map((row) => row.scope)).not.toContain('old-window')
})

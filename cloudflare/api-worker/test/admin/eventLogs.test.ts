import { expect } from 'vitest'
import type { ScenarioBackend, TestUser } from '../support/scenario'
import { scenario } from '../support/scenario'
import { EVENT_LOG, quiet } from './helpers'

/**
 * Fixed log rows (ids and timestamps are identical on both backends, so
 * ordering, confirmations and date filters can be compared exactly). They
 * are older than anything written during a scenario.
 */
const FIXTURE_LOGS = [
  { id: '6e000000-0000-4000-8000-000000000001', category: 'security', type: 'login_failed', target: 'authentication', result: 'failed', at: '2020-01-01T10:00:00.000Z' },
  { id: '6e000000-0000-4000-8000-000000000002', category: 'audit', type: 'schedule_cleared', target: 'user', result: 'succeeded', at: '2020-01-02T10:00:00.000Z' },
  { id: '6e000000-0000-4000-8000-000000000003', category: 'audit', type: 'profile_name_changed', target: 'user', result: 'succeeded', at: '2020-01-02T10:00:00.000Z' },
  { id: '6e000000-0000-4000-8000-000000000004', category: 'import', type: 'schedule_import_failed', target: 'schedule_import', result: 'failed', at: '2020-01-03T10:00:00.000Z' },
  { id: '6e000000-0000-4000-8000-000000000005', category: 'admin', type: 'admin_promoted', target: 'role', result: 'succeeded', at: '2020-01-04T10:00:00.000Z' },
] as const

async function insertFixtureLogs(backend: ScenarioBackend, actor: TestUser): Promise<void> {
  const values = FIXTURE_LOGS.map((log) =>
    `('${log.id}', '${log.category}', '${log.type}', '${actor.id}', '${actor.name}', '${log.target}', '${log.id.slice(-4)}', '${log.result}', '{"fixture":true}', '${log.at}')`)
  const columns = 'id, log_category, event_type, actor_user_id, actor_name, target_type, target_id, result, metadata, created_at'
  await quiet(backend, `insert into public.event_logs (${columns}) values ${values.join(', ')}`, `INSERT INTO event_logs (${columns}) VALUES ${values.join(', ')}`)
}

const FIXTURES_ONLY = { p_created_to: '2020-12-31T00:00:00Z' }

scenario('only elevated administrators can read or delete the protected logs', async (backend) => {
  const student = await backend.user()
  const admin = await backend.user({ admin: true, name: 'Normal Admin' })
  const suspended = await backend.user({ superAdmin: true, suspended: 'Fixture' })
  for (const caller of [student, admin, suspended]) {
    for (const [name, args] of [
      ['super_admin_list_logs', {}],
      ['super_admin_list_logs_page', {}],
      ['super_admin_delete_log', { p_log_id: FIXTURE_LOGS[0].id, p_confirmation: 'DELETE LOG 6E000000' }],
      ['super_admin_delete_logs', { p_confirmation: 'DELETE FILTERED LOGS PERMANENTLY' }],
      ['super_admin_get_activity_summary', {}],
      ['super_admin_get_site_reset_preview', {}],
    ] as const) {
      expect(await backend.as(caller).rpcError(name, args)).toEqual({ code: '42501', message: 'elevated_administrator_access_required' })
    }
  }
  for (const name of ['super_admin_list_logs', 'super_admin_list_logs_page', 'super_admin_get_activity_summary', 'super_admin_get_site_reset_preview']) {
    expect((await backend.anon.rpcError(name, {})).code).toBe('42501')
  }
  await backend.inspect('nothing was logged', EVENT_LOG)
})

scenario('the protected log lists and filters rows newest first', async (backend) => {
  const elevated = await backend.user({ superAdmin: true, name: 'Daniel Super' })
  const target = await backend.user({ name: 'Elevated Target' })
  await insertFixtureLogs(backend, target)

  const fixtures = await backend.as(elevated).rpc<Array<Record<string, unknown>>>('super_admin_list_logs', FIXTURES_ONLY)
  // Equal timestamps fall back to the id, descending.
  expect(fixtures.map((row) => row.id)).toEqual([...FIXTURE_LOGS].reverse().map((log) => log.id))
  expect(fixtures[0]).toMatchObject({ log_category: 'admin', actor_user_id: target.id, actor_name: 'Elevated Target', metadata: { fixture: true } })

  // super_admin_event_logs.test.sql: account creation, user name and user id filters.
  const created = await backend.as(elevated).rpc<Array<Record<string, unknown>>>('super_admin_list_logs', { p_event: 'account_created' })
  expect(created.map((row) => row.subject_user_id)).toEqual([target.id, elevated.id])
  expect((await backend.as(elevated).rpc<unknown[]>('super_admin_list_logs', { p_user: '  elevated TARGET ', p_created_to: '2020-12-31T00:00:00Z' })).length).toBe(5)
  expect((await backend.as(elevated).rpc<unknown[]>('super_admin_list_logs', { p_user: target.id, p_category: 'security' })).length).toBe(2)

  // Event, target and user filters are case-insensitive substring matches with LIKE wildcards; category and result are exact.
  const filtered = async (args: Record<string, unknown>) =>
    (await backend.as(elevated).rpc<Array<Record<string, unknown>>>('super_admin_list_logs', { ...FIXTURES_ONLY, ...args })).map((row) => row.event_type)
  expect(await filtered({ p_event: 'SCHEDULE' })).toEqual(['schedule_import_failed', 'schedule_cleared'])
  expect(await filtered({ p_event: 'n_p' })).toEqual(['admin_promoted'])
  expect(await filtered({ p_event: '  ' })).toHaveLength(5)
  expect(await filtered({ p_target: 'ROLE' })).toEqual(['admin_promoted'])
  expect(await filtered({ p_target: '0003' })).toEqual(['profile_name_changed'])
  expect(await filtered({ p_category: 'audit' })).toEqual(['profile_name_changed', 'schedule_cleared'])
  expect(await filtered({ p_category: '' })).toHaveLength(5)
  expect(await filtered({ p_category: 'AUDIT' })).toEqual([])
  expect(await filtered({ p_result: 'failed' })).toEqual(['schedule_import_failed', 'login_failed'])
  expect(await filtered({ p_created_from: '2020-01-02T10:00:00Z', p_created_to: '2020-01-03T10:00:00+00:00' }))
    .toEqual(['schedule_import_failed', 'profile_name_changed', 'schedule_cleared'])
  expect(await filtered({ p_user: 'nobody' })).toEqual([])

  // Limits are clamped to 1..250 and offsets to >= 0.
  expect(await filtered({ p_limit: 2, p_offset: 1 })).toEqual(['schedule_import_failed', 'profile_name_changed'])
  expect(await filtered({ p_limit: 0 })).toEqual(['admin_promoted'])
  expect(await filtered({ p_limit: null, p_offset: null })).toHaveLength(5)
  expect(await filtered({ p_limit: -5, p_offset: -3 })).toEqual(['admin_promoted'])

  // Every listing is itself logged, before the rows are read, so it sees its own entry.
  const latest = await backend.as(elevated).rpc<Array<Record<string, unknown>>>('super_admin_list_logs', { p_limit: 1 })
  expect(latest[0]).toMatchObject({ event_type: 'audit_logs_accessed', actor_user_id: elevated.id, target_type: 'event_logs' })
  await backend.inspect('access entries', {
    pg: `select metadata from public.event_logs where event_type = 'audit_logs_accessed' order by created_at`,
    sqlite: `select metadata from event_logs where event_type = 'audit_logs_accessed' order by created_at`,
  })
})

scenario('the paged log returns the total count and logs only the first page', async (backend) => {
  const elevated = await backend.user({ superAdmin: true })
  const target = await backend.user({ name: 'Elevated Target' })
  await insertFixtureLogs(backend, target)

  const first = await backend.as(elevated).rpc<{ total_count: number; logs: Array<Record<string, unknown>> }>('super_admin_list_logs_page', {
    ...FIXTURES_ONLY, p_limit: 2,
  })
  expect(first.total_count).toBe(5)
  expect(first.logs.map((row) => row.event_type)).toEqual(['admin_promoted', 'schedule_import_failed'])
  expect(Object.keys(first.logs[0]).sort()).toEqual([
    'actor_name', 'actor_user_id', 'created_at', 'event_type', 'id', 'log_category', 'metadata',
    'result', 'subject_name', 'subject_user_id', 'target_id', 'target_type',
  ])
  const second = await backend.as(elevated).rpc<{ total_count: number; logs: unknown[] }>('super_admin_list_logs_page', { ...FIXTURES_ONLY, p_limit: 2, p_offset: 4 })
  expect(second.total_count).toBe(5)
  expect(second.logs).toHaveLength(1)
  const empty = await backend.as(elevated).rpc('super_admin_list_logs_page', { ...FIXTURES_ONLY, p_offset: 10 })
  expect(empty).toEqual({ total_count: 5, logs: [] })
  await backend.as(elevated).rpc('super_admin_list_logs_page', { p_category: 'admin', p_event: ' audit ', p_user: 'x', p_target: ' ', p_limit: 900 })
  await backend.as(elevated).rpc('super_admin_list_logs_page', { p_limit: null, p_offset: -1 })
  const defaults = await backend.as(elevated).rpc<{ total_count: number; logs: Array<Record<string, unknown>> }>('super_admin_list_logs_page', { p_category: 'admin' })
  expect(defaults.logs[0]).toMatchObject({ event_type: 'audit_logs_accessed' })

  await backend.inspect('access entries', {
    pg: `select metadata from public.event_logs where event_type = 'audit_logs_accessed' order by created_at`,
    sqlite: `select metadata from event_logs where event_type = 'audit_logs_accessed' order by created_at`,
  })
})

scenario('elevated administrators permanently delete one log row', async (backend) => {
  const elevated = await backend.user({ superAdmin: true })
  const target = await backend.user({ name: 'Elevated Target' })
  await insertFixtureLogs(backend, target)
  const [first, second] = FIXTURE_LOGS

  expect(await backend.as(elevated).rpcError('super_admin_delete_log', { p_log_id: first.id, p_confirmation: 'DELETE LOG 6e000000' }))
    .toEqual({ code: '22023', message: 'log_deletion_confirmation_mismatch' })
  expect(await backend.as(elevated).rpcError('super_admin_delete_log', { p_log_id: '6e000000-0000-4000-8000-000000000099', p_confirmation: 'DELETE LOG 6E000000' }))
    .toEqual({ code: 'P0002', message: 'log_not_found' })
  expect(await backend.as(elevated).rpcError('super_admin_delete_log', { p_log_id: null, p_confirmation: 'DELETE LOG 6E000000' }))
    .toEqual({ code: 'P0002', message: 'log_not_found' })
  await backend.as(elevated).rpc('super_admin_delete_log', { p_log_id: first.id, p_confirmation: 'DELETE LOG 6E000000' })
  // A NULL confirmation compares as unknown and does not stop the deletion (as in the original).
  await backend.as(elevated).rpc('super_admin_delete_log', { p_log_id: second.id, p_confirmation: null })
  expect(await backend.as(elevated).rpcError('super_admin_delete_log', { p_log_id: first.id, p_confirmation: 'DELETE LOG 6E000000' }))
    .toEqual({ code: 'P0002', message: 'log_not_found' })

  await backend.inspect('activity log', EVENT_LOG)
})

scenario('elevated administrators permanently delete filtered log rows', async (backend) => {
  const elevated = await backend.user({ superAdmin: true })
  const target = await backend.user({ name: 'Elevated Target' })
  await insertFixtureLogs(backend, target)

  expect(await backend.as(elevated).rpcError('super_admin_delete_logs', { ...FIXTURES_ONLY, p_confirmation: 'delete filtered logs permanently' }))
    .toEqual({ code: '22023', message: 'log_deletion_confirmation_mismatch' })
  // The confirmation defaults to the empty string, which does not match.
  expect(await backend.as(elevated).rpcError('super_admin_delete_logs', FIXTURES_ONLY))
    .toEqual({ code: '22023', message: 'log_deletion_confirmation_mismatch' })
  expect(await backend.as(elevated).rpc('super_admin_delete_logs', {
    ...FIXTURES_ONLY, p_result: 'failed', p_event: ' import ', p_confirmation: 'DELETE FILTERED LOGS PERMANENTLY',
  })).toBe(1)
  expect(await backend.as(elevated).rpc('super_admin_delete_logs', {
    p_created_from: '2020-01-02T00:00:00Z', p_created_to: '2020-01-02T23:59:59Z', p_user: target.id, p_target: 'USER', p_category: 'audit',
    p_confirmation: 'DELETE FILTERED LOGS PERMANENTLY',
  })).toBe(2)
  expect(await backend.as(elevated).rpc('super_admin_delete_logs', { p_event: 'no_such_event', p_confirmation: 'DELETE FILTERED LOGS PERMANENTLY' })).toBe(0)
  // A NULL confirmation does not stop the deletion either.
  expect(await backend.as(elevated).rpc('super_admin_delete_logs', { ...FIXTURES_ONLY, p_confirmation: null })).toBe(2)

  await backend.inspect('activity log', EVENT_LOG)
})

scenario('elevated administrators see the activity summary', async (backend) => {
  const elevated = await backend.user({ superAdmin: true })
  const recent = await backend.user()
  const lastWeek = await backend.user()
  const longAgo = await backend.user()
  await quiet(
    backend,
    `update public.profiles set last_active_at = now() - interval '2 hours' where id = '${recent.id}';
     update public.profiles set last_active_at = now() - interval '3 days' where id = '${lastWeek.id}';
     update public.profiles set last_active_at = now() - interval '10 days' where id = '${longAgo.id}'`,
    [
      `UPDATE profiles SET last_active_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-2 hours') WHERE id = '${recent.id}'`,
      `UPDATE profiles SET last_active_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-3 days') WHERE id = '${lastWeek.id}'`,
      `UPDATE profiles SET last_active_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-10 days') WHERE id = '${longAgo.id}'`,
    ],
  )
  expect(await backend.as(elevated).rpc('super_admin_get_activity_summary')).toEqual([{
    total_users: 4, daily_active_users: 1, weekly_active_users: 2, schedule_imports: 0, schedules_shared: 0, access_requests: 0,
  }])
  await quiet(
    backend,
    `insert into private.user_activity_metrics (user_id, share_button_press_count, schedule_import_count, schedule_access_request_count)
     values ('${recent.id}', 3, 2, 1), ('${lastWeek.id}', 4, 0, 5)`,
    `INSERT INTO user_activity_metrics (user_id, share_button_press_count, schedule_import_count, schedule_access_request_count)
     VALUES ('${recent.id}', 3, 2, 1), ('${lastWeek.id}', 4, 0, 5)`,
  )
  expect(await backend.as(elevated).rpc('super_admin_get_activity_summary')).toEqual([{
    total_users: 4, daily_active_users: 1, weekly_active_users: 2, schedule_imports: 2, schedules_shared: 7, access_requests: 6,
  }])
})

import { expect } from 'vitest'
import { bellScheduleSyncDueAt } from '../../src/domain/bell/sync'
import { scenario, type ScenarioBackend } from '../support/scenario'
import {
  ADMIN_EVENTS, SCHEDULE, SCHOOL_DAYS, easternDate, easternHourMinute, shiftDate, widenSchoolYearAround, type AdminDay,
} from './helpers'

// Port of the newsletter-sync assertions in supabase/tests/database/bell_schedule_countdown.test.sql, plus the
// claim/finish protocol: authorization, every validation branch, per-item application, idempotency, unfinished
// ("stale") runs, history pruning, and the once-per-day scheduled claim.
//
// Dates are taken relative to one school-local "today" computed in the test, and the school year is widened around
// it (as the pgTAP suite did), so the scenarios hold on any day the suite runs.

interface Claim {
  claimed: boolean
  reason?: string
  run_id?: string
  model_id?: string
  preview?: boolean | null
}

interface Finish {
  run_id: string
  status: string
  applied_dates: { date: string; campus: string }[]
  skipped_dates: Record<string, unknown>[]
}

const SYNC_RUNS = {
  pg: `select trigger_type, status, actor_id, claimed_school_date::text as claimed_school_date, model_id, source_hash, source_section,
         raw_gemini_json, validated_extraction, evidence, applied_dates, skipped_dates, error_message, timing_ms,
         (completed_at is not null)::int as completed
       from private.bell_schedule_sync_runs order by created_at`,
  sqlite: `select trigger_type, status, actor_id, claimed_school_date, model_id, source_hash, source_section,
             raw_gemini_json, validated_extraction, evidence, applied_dates, skipped_dates, error_message, timing_ms,
             completed_at is not null as completed
           from bell_schedule_sync_runs order by created_at`,
}

function finishArgs(runId: string | null, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    p_run_id: runId, p_status: 'succeeded', p_source_hash: null, p_source_section: 'Bell Schedule', p_raw_json: [],
    p_validated: [], p_error: null, p_timing_ms: 100, ...overrides,
  }
}

async function manualClaim(backend: ScenarioBackend, actorId: string, preview = false): Promise<string> {
  const claim = await backend.service.rpc<Claim>('service_claim_bell_schedule_sync', { p_actor_id: actorId, p_trigger: 'manual', p_preview: preview })
  expect(claim.claimed).toBe(true)
  return claim.run_id as string
}

scenario('claiming a sync run is restricted and returns the newsletter source', async (backend) => {
  const admin = await backend.user({ admin: true })
  const student = await backend.user()

  expect(await backend.service.rpcError('service_claim_bell_schedule_sync', { p_actor_id: student.id, p_trigger: 'manual' }))
    .toEqual({ code: '42501', message: 'administrator_access_required' })
  expect(await backend.service.rpcError('service_claim_bell_schedule_sync', { p_actor_id: null, p_trigger: 'manual' }))
    .toEqual({ code: '42501', message: 'administrator_access_required' })
  expect(await backend.service.rpcError('service_claim_bell_schedule_sync', { p_actor_id: admin.id, p_trigger: 'hourly' }))
    .toEqual({ code: '22023', message: 'invalid_sync_trigger' })
  expect(await backend.service.rpcError('service_claim_bell_schedule_sync', { p_actor_id: admin.id, p_trigger: 'scheduled' }))
    .toEqual({ code: '22023', message: 'scheduled_sync_actor_must_be_empty' })
  // Scheduled sync is disabled in the seeded settings.
  expect(await backend.service.rpc('service_claim_bell_schedule_sync', { p_actor_id: null, p_trigger: 'scheduled' }))
    .toEqual({ claimed: false, reason: 'not_due' })
  // A NULL trigger passes the trigger checks; without preview it then fails the NOT NULL column.
  expect((await backend.service.rpcError('service_claim_bell_schedule_sync', { p_actor_id: null, p_trigger: null })).code).toBe('23502')
  // Signed-in and anonymous callers never reach these: the original granted them to service_role only, and the port
  // registers them as Worker-internal functions that are not routed over HTTP at all.

  const claim = await backend.service.rpc<Record<string, unknown>>('service_claim_bell_schedule_sync', { p_actor_id: admin.id, p_trigger: 'manual' })
  expect(claim).toMatchObject({
    claimed: true, preview: false, model_id: 'gemini-3.5-flash-lite', school_timezone: 'America/New_York',
    school_year_start: '2026-08-18', school_year_end: '2027-05-28',
  })
  expect(claim).toHaveProperty('newsletter_document_url')
  expect(claim).not.toHaveProperty('bell_schedule_document_url')
  const preview = await backend.service.rpc<Claim>('service_claim_bell_schedule_sync', { p_actor_id: admin.id, p_trigger: 'manual', p_preview: true })
  expect(preview).toMatchObject({ claimed: true, preview: true })
  // With preview, even a NULL trigger opens a preview run (the NULL comparisons never reject it).
  expect(await backend.service.rpc('service_claim_bell_schedule_sync', { p_actor_id: null, p_trigger: null, p_preview: true }))
    .toMatchObject({ claimed: true, preview: true })
  await backend.inspect('runs', SYNC_RUNS)
})

scenario('finishing a successful run applies extracted days but never overwrites manual locks', async (backend) => {
  const admin = await backend.user({ admin: true })
  const today = easternDate(new Date())
  await widenSchoolYearAround(backend, today)
  const day = (offset: number) => shiftDate(today, offset)

  // pgTAP: an administrator locks today on NAI, and a later day on NASH.
  expect(await backend.as(admin).rpc('admin_bulk_assign_school_days', {
    p_dates: [today], p_campuses: ['NAI'], p_day_type: 'A', p_no_school: false, p_schedule_id: SCHEDULE.halfDay,
  })).toBe(1)
  await backend.as(admin).rpc('admin_bulk_assign_school_days', {
    p_dates: [day(5)], p_campuses: ['NASH'], p_day_type: 'A', p_no_school: false, p_schedule_id: SCHEDULE.halfDay,
  })
  // An unlocked manual day is managed by the sync again.
  await backend.as(admin).rpc('admin_bulk_assign_school_days', {
    p_dates: [day(6)], p_campuses: ['NAI'], p_day_type: 'A', p_no_school: false, p_schedule_id: SCHEDULE.halfDay,
  })
  await backend.as(admin).rpc('admin_unlock_school_day_overrides', { p_dates: [day(6)], p_campuses: ['NAI'] })

  const runId = await manualClaim(backend, admin.id)
  const validated = [
    { date: today, day_type: 'B', no_school: false, schedule_key: 'regular', campus: 'NAI', evidence: 'Regular Bell Schedule' },
    { date: day(1), day_type: ' b ', schedule_key: ' Two_Hour_Delay ', campus: 'both', evidence: '  2-Hour Delay  ' },
    { date: day(2), schedule_key: 'nash_early_dismissal', evidence: 'NASH early dismissal' },
    { date: day(3), no_school: true, schedule_key: 'does_not_matter', campus: 'NASH', evidence: 'No school' },
    { date: day(4), schedule_key: 'activity_1', evidence: 'Activity  PERIOD after first period' },
    { date: day(5), evidence: 'Regular' },
    { date: day(6), campus: 'NAI', evidence: 'Regular' },
    { date: day(7), schedule_key: 'activity_1', evidence: 'Activity schedule (no period named)' },
    { date: day(-15), evidence: 'Too old' },
    { date: day(36), evidence: 'Too far ahead' },
    { date: 'garbage', evidence: 'Bad date' },
    { date: day(8), campus: 'MARS', evidence: 'Bad campus' },
    { date: day(8), day_type: 'C', evidence: 'Bad day type' },
    { date: day(8), evidence: '   ' },
    { date: day(8), schedule_key: 'mystery', evidence: 'Unknown schedule' },
    { date: day(8), no_school: 'maybe', evidence: 'Bad flag' },
    { campus: 'NAI', evidence: 'No date at all' },
    'not an object',
    { date: day(9), no_school: 'yes', evidence: 'x'.repeat(600) },
  ]
  const result = await backend.service.rpc<Finish>('service_finish_bell_schedule_sync', finishArgs(runId, {
    p_source_hash: 'source-hash-one', p_source_section: 'Regular Bell Schedule', p_raw_json: { model: 'x', items: [1, 2] }, p_validated: validated,
  }))
  expect(result.status).toBe('succeeded')
  expect(result.applied_dates).toEqual(expect.arrayContaining([
    { date: day(1), campus: 'NAI' }, { date: day(1), campus: 'NASH' }, { date: day(2), campus: 'NASH' }, { date: day(3), campus: 'NASH' },
    { date: day(5), campus: 'NAI' }, { date: day(6), campus: 'NAI' },
  ]))
  expect(result.skipped_dates).toEqual(expect.arrayContaining([
    { date: today, campus: 'NAI', reason: 'manual_override' },
    { date: day(2), campus: 'NAI', reason: 'campus_mismatch' },
    { date: day(5), campus: 'NASH', reason: 'manual_override' },
    { date: day(7), campus: null, reason: 'activity_period_evidence_required' },
    { date: day(-15), campus: null, reason: 'sync_date_out_of_bounds' },
    { date: day(8), campus: 'MARS', reason: 'invalid_sync_campus' },
    { date: day(8), campus: null, reason: 'unknown_sync_schedule_key' },
    { date: null, campus: null, reason: 'sync_evidence_required' },
  ]))

  // pgTAP: the manual source survives, and the preserved override appears in the run history.
  const todayRow = (await backend.as(admin).rpc<AdminDay[]>('admin_list_school_days', { p_start_date: today, p_days: 1 }))[0]
  expect(todayRow).toMatchObject({ source: 'manual', manual_locked: true, schedule_key: 'half_day' })
  const history = await backend.as(admin).rpc<Record<string, unknown>[]>('admin_list_bell_schedule_sync_runs', { p_limit: 1 })
  expect((history[0].skipped_dates as Record<string, unknown>[])[0]).toMatchObject({ reason: 'manual_override' })
  await backend.inspect('school days', SCHOOL_DAYS)
  await backend.inspect('runs', SYNC_RUNS)

  // pgTAP: an unchanged successful source is idempotent.
  const second = await manualClaim(backend, admin.id)
  expect(await backend.service.rpc('service_finish_bell_schedule_sync', finishArgs(second, {
    p_source_hash: 'source-hash-one', p_source_section: 'Monday Regular Bell Schedule', p_validated: [{ date: day(10), evidence: 'Would apply' }], p_timing_ms: 50,
  }))).toEqual({ run_id: second, status: 'skipped', applied_dates: [], skipped_dates: [{ reason: 'unchanged_source' }] })
  // A run finishes exactly once.
  expect(await backend.service.rpcError('service_finish_bell_schedule_sync', finishArgs(second)))
    .toEqual({ code: '23505', message: 'bell_schedule_sync_run_already_finished' })
  await backend.inspect('school days after idempotent run', SCHOOL_DAYS)
})

scenario('finishing validates the run, status, timing, payload size and extraction', async (backend) => {
  const admin = await backend.user({ admin: true })
  const runId = await manualClaim(backend, admin.id)
  const fail = async (args: Record<string, unknown>) => backend.service.rpcError('service_finish_bell_schedule_sync', args)

  expect(await fail(finishArgs('00000000-0000-4000-8000-00000000abcd'))).toEqual({ code: 'P0002', message: 'bell_schedule_sync_run_not_found' })
  expect(await fail(finishArgs(null))).toEqual({ code: 'P0002', message: 'bell_schedule_sync_run_not_found' })
  expect(await fail(finishArgs(runId, { p_status: 'done' }))).toEqual({ code: '22023', message: 'invalid_sync_run_status' })
  expect(await fail(finishArgs(runId, { p_status: 'running' }))).toEqual({ code: '22023', message: 'invalid_sync_run_status' })
  expect(await fail(finishArgs(runId, { p_timing_ms: -1 }))).toEqual({ code: '22023', message: 'invalid_sync_run_timing' })
  expect(await fail(finishArgs(runId, { p_timing_ms: 300001 }))).toEqual({ code: '22023', message: 'invalid_sync_run_timing' })
  expect(await fail(finishArgs(runId, { p_source_section: 'x'.repeat(50001) }))).toEqual({ code: '22023', message: 'sync_run_payload_too_large' })
  expect(await fail(finishArgs(runId, { p_error: 'x'.repeat(2001) }))).toEqual({ code: '22023', message: 'sync_run_payload_too_large' })
  // The raw JSON is measured in its jsonb text form (`[1, 1, ...]`): 50001 items is 150003 characters there.
  expect(await fail(finishArgs(runId, { p_status: 'failed', p_raw_json: Array.from({ length: 50001 }, () => 1) })))
    .toEqual({ code: '22023', message: 'sync_run_payload_too_large' })
  expect(await fail(finishArgs(runId, { p_validated: { date: '2026-08-24' } }))).toEqual({ code: '22023', message: 'invalid_sync_extraction' })
  expect(await fail(finishArgs(runId, { p_status: 'previewed', p_validated: 'text' }))).toEqual({ code: '22023', message: 'invalid_sync_extraction' })
  expect(await fail(finishArgs(runId, { p_validated: Array.from({ length: 31 }, () => ({})) }))).toEqual({ code: '22023', message: 'invalid_sync_extraction' })
  // A NULL status passes the status check and fails the NOT NULL column.
  expect((await fail(finishArgs(runId, { p_status: null }))).code).toBe('23502')
  // Failed calls changed nothing; the boundary sizes are accepted.
  expect(await backend.service.rpc('service_finish_bell_schedule_sync', finishArgs(runId, {
    p_status: 'failed', p_raw_json: Array.from({ length: 50000 }, () => 1), p_source_section: 'x'.repeat(50000),
    p_error: 'e'.repeat(2000), p_timing_ms: 300000, p_validated: { not: 'checked when failed' },
  }))).toEqual({ run_id: runId, status: 'failed', applied_dates: [], skipped_dates: [] })

  // A NULL extraction counts as empty for a success.
  const nullExtraction = await manualClaim(backend, admin.id)
  expect(await backend.service.rpc('service_finish_bell_schedule_sync', finishArgs(nullExtraction, { p_validated: null, p_raw_json: null, p_timing_ms: null })))
    .toEqual({ run_id: nullExtraction, status: 'succeeded', applied_dates: [], skipped_dates: [] })
  await backend.inspect('runs', {
    pg: `select status, length(source_section) as section_length, length(error_message) as error_length, timing_ms,
           validated_extraction, (raw_gemini_json is null)::int as raw_missing from private.bell_schedule_sync_runs order by created_at`,
    sqlite: `select status, length(source_section) as section_length, length(error_message) as error_length, timing_ms,
               validated_extraction, raw_gemini_json is null as raw_missing
             from bell_schedule_sync_runs order by created_at`,
  })
})

scenario('preview runs record evidence without touching the calendar, and unfinished runs stay open', async (backend) => {
  const admin = await backend.user({ admin: true })
  const today = easternDate(new Date())
  await widenSchoolYearAround(backend, today)

  // A preview claimed through the manual trigger.
  const previewRun = await manualClaim(backend, admin.id, true)
  const validated = [
    { date: today, evidence: '  Regular Bell Schedule  ', schedule_key: 'regular' },
    { date: 'not-a-date', evidence: 'e'.repeat(600) },
    { campus: 'NAI' },
  ]
  expect(await backend.service.rpc('service_finish_bell_schedule_sync', finishArgs(previewRun, {
    p_status: 'previewed', p_source_hash: 'preview-hash', p_validated: validated,
  }))).toEqual({ run_id: previewRun, status: 'previewed', applied_dates: [], skipped_dates: [] })

  // A preview run reported as succeeded applies nothing either.
  const previewSuccess = await manualClaim(backend, admin.id, true)
  expect(await backend.service.rpc('service_finish_bell_schedule_sync', finishArgs(previewSuccess, {
    p_source_hash: 'preview-success-hash', p_validated: validated,
  }))).toEqual({ run_id: previewSuccess, status: 'succeeded', applied_dates: [], skipped_dates: [] })
  expect(await backend.inspect('school days', SCHOOL_DAYS)).toEqual([])

  // There is no lease: an unfinished run does not block a new claim, and it can still be finished later.
  const stale = await manualClaim(backend, admin.id)
  const fresh = await manualClaim(backend, admin.id)
  expect(stale).not.toBe(fresh)
  const freshResult = await backend.service.rpc<Finish>('service_finish_bell_schedule_sync', finishArgs(fresh, {
    p_source_hash: 'fresh-hash', p_validated: [{ date: today, campus: 'NASH', evidence: 'Regular' }],
  }))
  expect(freshResult.applied_dates).toEqual([{ date: today, campus: 'NASH' }])
  const runs = await backend.as(admin).rpc<Record<string, unknown>[]>('admin_list_bell_schedule_sync_runs', {})
  expect(runs.map((run) => run.status)).toEqual(['succeeded', 'running', 'succeeded', 'previewed'])
  expect(runs.map((run) => run.trigger_type)).toEqual(['manual', 'manual', 'preview', 'preview'])
  // The stale run can still close, with the same hash as the fresh one: it becomes skipped instead of re-applying.
  expect(await backend.service.rpc('service_finish_bell_schedule_sync', finishArgs(stale, { p_source_hash: 'fresh-hash', p_validated: [] })))
    .toEqual({ run_id: stale, status: 'skipped', applied_dates: [], skipped_dates: [{ reason: 'unchanged_source' }] })
  expect(await backend.service.rpcError('service_finish_bell_schedule_sync', finishArgs(stale, { p_status: 'failed' })))
    .toEqual({ code: '23505', message: 'bell_schedule_sync_run_already_finished' })

  for (const limit of [0, 51, null]) {
    expect(await backend.as(admin).rpcError('admin_list_bell_schedule_sync_runs', { p_limit: limit }))
      .toEqual({ code: '22023', message: 'sync_history_limit_out_of_bounds' })
  }
  expect(await backend.as(admin).rpc('admin_list_bell_schedule_sync_runs', { p_limit: 2 })).toHaveLength(2)
  await backend.inspect('runs', SYNC_RUNS)
  await backend.inspect('school days', SCHOOL_DAYS)
})

scenario('finishing a run keeps only the newest 100 runs', async (backend) => {
  const admin = await backend.user({ admin: true })
  await backend.sql({
    pg: `insert into private.bell_schedule_sync_runs (trigger_type, status, source_hash, created_at)
         select 'manual', 'failed', 'old-' || g, now() - make_interval(days => g) from generate_series(1, 100) g`,
    sqlite: `with recursive g(n) as (select 1 union all select n + 1 from g where n < 100)
             insert into bell_schedule_sync_runs (trigger_type, status, source_hash, created_at)
             select 'manual', 'failed', 'old-' || n, strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-' || n || ' days') from g`,
  })
  // An assignment written by the oldest run loses its run reference when the run is pruned.
  await backend.sql({
    pg: `insert into private.school_day_assignments (school_date, campus, schedule_id, source, sync_run_id)
         select '2026-08-24', 'NAI', $1::uuid, 'ai', id from private.bell_schedule_sync_runs where source_hash = 'old-100'`,
    sqlite: `insert into school_day_assignments (school_date, campus, schedule_id, source, sync_run_id)
             select '2026-08-24', 'NAI', ?, 'ai', id from bell_schedule_sync_runs where source_hash = 'old-100'`,
  }, [SCHEDULE.regular])
  const runId = await manualClaim(backend, admin.id)
  await backend.service.rpc('service_finish_bell_schedule_sync', finishArgs(runId, { p_status: 'failed', p_error: 'Gemini unavailable' }))
  const remaining = await backend.inspect<{ total: number; oldest: string }>('remaining runs', {
    pg: `select count(*)::int as total, (select source_hash from private.bell_schedule_sync_runs order by created_at limit 1) as oldest
         from private.bell_schedule_sync_runs`,
    sqlite: `select count(*) as total, (select source_hash from bell_schedule_sync_runs order by created_at limit 1) as oldest
             from bell_schedule_sync_runs`,
  })
  expect(remaining).toEqual([{ total: 100, oldest: 'old-99' }])
  await backend.inspect('orphaned assignment', SCHOOL_DAYS)
})

scenario('a scheduled sync is due once per school day and claimed once', async (backend) => {
  const now = new Date()
  const today = easternDate(now)
  const { hour, minute } = easternHourMinute(now)
  const syncTime = `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}:00`
  // A window starting after 23:55 wraps past midnight and never opens (`time + interval` wraps).
  const windowOpen = hour < 23 || minute < 55
  await backend.sql({
    pg: `update private.school_year_settings set sync_enabled = true, sync_time = $1::time where singleton`,
    sqlite: `update school_year_settings set sync_enabled = 1, sync_time = ? where singleton = 1`,
  }, [syncTime])
  // The original's due check (`invoke_due_bell_schedule_sync`) needs the Vault secrets to make its HTTP call.
  await backend.sql({
    pg: `insert into vault.decrypted_secrets (name, decrypted_secret) values ('bell_schedule_project_url', 'https://project.example'), ('bell_schedule_sync_token', 'token')`,
    sqlite: 'select 1',
  })

  // Compares the port's due decision with the original function's.
  const checkDue = async (label: string): Promise<boolean> => {
    const settings = (await backend.sql<{ sync_enabled: number | boolean; sync_time: string; last_scheduled_claim_date: string | null }>({
      pg: `select sync_enabled::int as sync_enabled, sync_time::text as sync_time, last_scheduled_claim_date::text as last_scheduled_claim_date from private.school_year_settings`,
      sqlite: 'select sync_enabled, sync_time, last_scheduled_claim_date from school_year_settings',
    }))[0]
    const portDue = bellScheduleSyncDueAt({ ...settings, sync_enabled: Number(settings.sync_enabled) }, new Date().toISOString())
    const rows = await backend.inspect<{ due: number }>(label, {
      pg: 'select (private.invoke_due_bell_schedule_sync() is not null)::int + 0 * $1::int as due',
      sqlite: 'select ? as due',
    }, [portDue ? 1 : 0])
    return rows[0].due === 1
  }

  expect(await checkDue('due before the claim')).toBe(windowOpen)
  const first = await backend.service.rpc<Claim>('service_claim_bell_schedule_sync', { p_actor_id: null, p_trigger: 'scheduled' })
  if (windowOpen) {
    expect(first).toMatchObject({ claimed: true, preview: false })
    expect(await checkDue('due after the claim')).toBe(false)
    expect(await backend.service.rpc('service_claim_bell_schedule_sync', { p_actor_id: null, p_trigger: 'scheduled' }))
      .toEqual({ claimed: false, reason: 'already_claimed' })

    // If the settings lose track of today's claim, the unique index still refuses a second scheduled run,
    // and the settings update is rolled back with it.
    await backend.sql({
      pg: 'update private.school_year_settings set last_scheduled_claim_date = null where singleton',
      sqlite: 'update school_year_settings set last_scheduled_claim_date = null where singleton = 1',
    })
    expect(await checkDue('due with the marker cleared')).toBe(true)
    expect(await backend.service.rpc('service_claim_bell_schedule_sync', { p_actor_id: null, p_trigger: 'scheduled' }))
      .toEqual({ claimed: false, reason: 'already_claimed' })
    // A scheduled preview is a `preview` run, outside that index: it is claimed and sets the marker.
    expect(await backend.service.rpc('service_claim_bell_schedule_sync', { p_actor_id: null, p_trigger: 'scheduled', p_preview: true }))
      .toMatchObject({ claimed: true, preview: true })
  } else {
    expect(first).toEqual({ claimed: false, reason: 'not_due' })
  }
  const rows = await backend.inspect<{ claimed_school_date: string | null }>('scheduled runs', {
    pg: `select trigger_type, status, claimed_school_date::text as claimed_school_date from private.bell_schedule_sync_runs order by created_at`,
    sqlite: 'select trigger_type, status, claimed_school_date from bell_schedule_sync_runs order by created_at',
  })
  if (windowOpen) expect(rows.every((row) => row.claimed_school_date === today)).toBe(true)
  await backend.inspect('settings marker', {
    pg: 'select last_scheduled_claim_date::text as marker from private.school_year_settings',
    sqlite: 'select last_scheduled_claim_date as marker from school_year_settings',
  })

  // Disabled sync is never due.
  await backend.sql({
    pg: 'update private.school_year_settings set sync_enabled = false, last_scheduled_claim_date = null where singleton',
    sqlite: 'update school_year_settings set sync_enabled = 0, last_scheduled_claim_date = null where singleton = 1',
  })
  expect(await checkDue('due while disabled')).toBe(false)
  await backend.inspect('admin events', ADMIN_EVENTS)
})

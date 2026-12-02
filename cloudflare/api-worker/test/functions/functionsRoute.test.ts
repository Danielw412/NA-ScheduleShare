import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CRON, runScheduled } from '../../src/cron'
import { scheduleImportRequest } from '../../src/functions/scheduleImport'
import { createFunctionLogger } from '../../src/observability'
import { FUNCTIONS, handleFunctions } from '../../src/routes/functions'
import { createWorkerHarness, recordedIssues, type WorkerHarness } from './support'
// Registers the scheduled sync with the cron table, as `src/index.ts` does.
import '../../src/functions/bellScheduleSync/scheduled'

/**
 * `POST /functions/bell-schedule-sync` and the scheduled run, against the
 * real database functions (claim, finish, due check) on an in-memory
 * database. Only Google Docs and Gemini are faked.
 */

const ORIGIN = 'https://app.example'

const newsletter = `Weekly Schedule
Monday, August 24, 2026 — A Day — Activity Period
* Modified morning schedule
Tuesday, August 25, 2026 — B Day — Regular Bell Schedule
* Classes follow the regular bell schedule`

const extraction = [
  { date: '2026-08-24', day_type: 'A', no_school: false, schedule_key: 'activity_1', campus: 'BOTH', evidence: 'Monday, August 24, 2026 — A Day — Activity Period' },
  { date: '2026-08-25', day_type: 'B', no_school: false, schedule_key: 'regular', campus: 'BOTH', evidence: 'Tuesday, August 25, 2026 — B Day — Regular Bell Schedule' },
]

const upstream = vi.fn<typeof fetch>(async (input) => {
  const url = String(input)
  if (url.startsWith('https://docs.google.com/')) return new Response(newsletter, { headers: { 'Content-Type': 'text/plain' } })
  if (url.startsWith('https://generativelanguage.googleapis.com/')) {
    return Response.json({ candidates: [{ content: { parts: [{ text: JSON.stringify(extraction) }] } }] })
  }
  throw new Error(`unexpected fetch ${url}`)
})

let harness: WorkerHarness
let pending: Promise<unknown>[]
const context = () => ({ waitUntil: (promise: Promise<unknown>) => { pending.push(promise) }, passThroughOnException: () => undefined, props: {} }) as unknown as ExecutionContext

function post(path: string, init: { token?: string; body?: unknown; method?: string } = {}) {
  const headers: Record<string, string> = { Origin: ORIGIN }
  if (init.token) headers.Authorization = `Bearer ${init.token}`
  if (init.body !== undefined) headers['Content-Type'] = 'application/json'
  const request = new Request(`https://api.example${path}`, {
    method: init.method ?? 'POST', headers, body: init.body === undefined ? undefined : JSON.stringify(init.body),
  })
  return handleFunctions(request, harness.env, new URL(request.url), context())
}

function syncRuns() {
  return harness.db.all<{ trigger_type: string; status: string; actor_id: string | null; claimed_school_date: string | null }>(
    'SELECT trigger_type, status, actor_id, claimed_school_date FROM bell_schedule_sync_runs ORDER BY created_at',
  )
}

beforeEach(() => {
  // Monday 2026-08-24, 06:02 in New York: inside the school year and five minutes after the seeded 06:00 sync time.
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2026-08-24T10:02:00.000Z'))
  vi.stubGlobal('fetch', upstream)
  upstream.mockClear()
  pending = []
  harness = createWorkerHarness()
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('screenshot import route', () => {
  it('declines a paused import before reading an image, recording usage or contacting Gemini', async () => {
    harness.env.SCREENSHOT_IMPORT_ENABLED = 'off'
    const request = upload()
    const response = await handleFunctions(request, harness.env, new URL(request.url), context())
    expect(response?.status).toBe(503)
    expect(await response?.json()).toMatchObject({ error: 'schedule_import_unavailable' })
    expect(request.bodyUsed).toBe(false)
    expect(harness.mediaStarts()).toBe(0)
    expect(harness.calls).toEqual([])
    expect(upstream).not.toHaveBeenCalled()
  })
  function upload(token?: string) {
    const form = new FormData()
    form.set('import_id', crypto.randomUUID())
    form.set('images', new File([Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10)], 'schedule.png', { type: 'image/png' }))
    const headers = new Headers({ Origin: ORIGIN })
    if (token) headers.set('Authorization', `Bearer ${token}`)
    return new Request('https://api.example/functions/schedule-import', { method: 'POST', headers, body: form })
  }

  it.each(['guest', 'student'])('matches a %s upload against the database and records the outcome', async (caller) => {
    const student = caller === 'student' ? harness.user('importer@example.com') : null
    const request = upload(student?.token)
    const output = { schedule: true, issue: '', rows: [{ course: 'Academic Biology', teacher: 'Taylor', term: 'FY', slots: ['A1', 'B1'] }] }
    upstream.mockImplementationOnce(async () => Response.json({ candidates: [{ content: { parts: [{ text: JSON.stringify(output) }] } }] }))
    const response = await handleFunctions(request, harness.env, new URL(request.url), context())
    expect(await response?.json()).toMatchObject({ rows: [{ course: { name: 'Academic Biology' } }], image_count: 1 })
    expect(response?.status).toBe(200)
    expect(response?.headers.get('Access-Control-Allow-Origin')).toBe(ORIGIN)
    expect(harness.calls).toContainEqual(expect.objectContaining({
      method: 'callInternal', args: ['record_schedule_import_backend_event', expect.objectContaining({ p_user_id: student?.userId ?? null, p_result: 'succeeded' })],
    }))
  })

  it('rejects an expired session before reading the screenshot', async () => {
    const request = upload('expired')
    const response = await handleFunctions(request, harness.env, new URL(request.url), context())
    expect(response?.status).toBe(401)
    expect(request.bodyUsed).toBe(false)
    expect(upstream).not.toHaveBeenCalled()
    expect(harness.mediaStarts()).toBe(0)
  })

  function suspend(userId: string) {
    harness.db.run(`UPDATE account_moderation SET suspended_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), suspension_reason = 'Test' WHERE user_id = ?`, userId)
  }

  it('rejects a suspended account in the Worker before starting a media object or reading the screenshot', async () => {
    const student = harness.user('suspended@example.com')
    suspend(student.userId)
    const request = upload(student.token)
    const response = await handleFunctions(request, harness.env, new URL(request.url), context())
    expect(response?.status).toBe(403)
    expect(await response?.json()).toMatchObject({ error: 'account_inactive' })
    expect(response?.headers.get('Access-Control-Allow-Origin')).toBe(ORIGIN)
    expect(request.bodyUsed).toBe(false)
    expect(harness.mediaStarts()).toBe(0)
    expect(harness.importLimiters.account.keys).toEqual([])
    expect(upstream).not.toHaveBeenCalled()
  })

  it('also rejects a suspended account inside the media object before reading the screenshot', async () => {
    const student = harness.user('suspended-media@example.com')
    suspend(student.userId)
    const request = upload(student.token)
    const response = await scheduleImportRequest(request, harness.env, createFunctionLogger('schedule-import', 'test'))
    expect(response.status).toBe(403)
    expect(await response.json()).toMatchObject({ error: 'account_inactive' })
    expect(request.bodyUsed).toBe(false)
    expect(harness.calls.map((call) => call.method)).not.toContain('callAsUser')
  })

  it('counts a signed-in import per account and refuses a burst without starting a media object', async () => {
    const student = harness.user('burst@example.com')
    harness.importLimiters.account.refusing = true
    const request = upload(student.token)
    const response = await handleFunctions(request, harness.env, new URL(request.url), context())
    expect(response?.status).toBe(429)
    expect(response?.headers.get('Retry-After')).toBe('60')
    expect(await response?.json()).toMatchObject({ error: 'rate_limit_exceeded' })
    expect(request.bodyUsed).toBe(false)
    expect(harness.mediaStarts()).toBe(0)
    // Keyed by the account, never the token, and never by the shared school address.
    expect(harness.importLimiters.account.keys).toEqual([student.userId])
    expect(harness.importLimiters.guest.keys).toEqual([])
  })

  it('counts a signed-out import per address and refuses a burst without starting a media object', async () => {
    harness.importLimiters.guest.refusing = true
    const request = upload()
    request.headers.set('CF-Connecting-IP', '198.51.100.20')
    const response = await handleFunctions(request, harness.env, new URL(request.url), context())
    expect(response?.status).toBe(429)
    expect(await response?.json()).toMatchObject({ error: 'rate_limit_exceeded' })
    expect(request.bodyUsed).toBe(false)
    expect(harness.mediaStarts()).toBe(0)
    expect(harness.importLimiters.guest.keys).toEqual(['198.51.100.20'])
    expect(harness.importLimiters.account.keys).toEqual([])
  })

  it('refuses a disallowed origin and a malformed Authorization header before any limiter or media object', async () => {
    const foreign = upload()
    foreign.headers.set('Origin', 'https://evil.example')
    const refused = await handleFunctions(foreign, harness.env, new URL(foreign.url), context())
    expect(refused?.status).toBe(403)
    expect(await refused?.json()).toMatchObject({ error: 'origin_not_allowed' })

    const malformed = upload()
    malformed.headers.set('Authorization', 'Basic abc')
    const expired = await handleFunctions(malformed, harness.env, new URL(malformed.url), context())
    expect(expired?.status).toBe(401)
    expect(await expired?.json()).toMatchObject({ error: 'session_expired' })

    expect(harness.importLimiters.account.keys).toEqual([])
    expect(harness.importLimiters.guest.keys).toEqual([])
    expect(harness.mediaStarts()).toBe(0)
  })
})

describe('POST /functions/bell-schedule-sync', () => {
  it('refuses a request without a session and a non-administrator before claiming anything', async () => {
    const anonymous = await post('/functions/bell-schedule-sync', { body: { trigger: 'manual', preview: true } })
    expect(anonymous?.status).toBe(401)
    expect(await anonymous?.json()).toEqual({ error: 'authentication_required', message: 'Sign in again before running the bell-schedule detector.' })
    expect(anonymous?.headers.get('Access-Control-Allow-Origin')).toBe(ORIGIN)
    expect(anonymous?.headers.get('Cache-Control')).toBe('no-store')

    const ended = await post('/functions/bell-schedule-sync', { token: 'ss_not-a-session', body: {} })
    expect(ended?.status).toBe(401)

    const student = harness.user('student@example.com')
    const forbidden = await post('/functions/bell-schedule-sync', { token: student.token, body: { preview: true } })
    expect(forbidden?.status).toBe(403)
    expect(await forbidden?.json()).toMatchObject({ error: 'administrator_access_required' })

    const scheduled = await post('/functions/bell-schedule-sync', { token: student.token, body: { trigger: 'scheduled' } })
    expect(scheduled?.status).toBe(403)
    expect(await scheduled?.json()).toMatchObject({ error: 'scheduled_trigger_not_allowed' })

    expect(syncRuns()).toEqual([])
    expect(upstream).not.toHaveBeenCalled()
  })

  it('lets an administrator preview: claims, reads the newsletter, asks Gemini, and records the run without applying', async () => {
    const admin = harness.user('admin@example.com', { admin: true })
    const response = await post('/functions/bell-schedule-sync', { token: admin.token, body: { trigger: 'manual', preview: true } })
    const body = await response?.json() as Record<string, unknown>

    expect(response?.status).toBe(200)
    expect(body).toMatchObject({ claimed: true, preview: true, status: 'previewed', applied_dates: [], skipped_dates: [] })
    expect(body.extraction).toEqual(extraction.map((row) => expect.objectContaining({ date: row.date, schedule_key: row.schedule_key })))
    expect(typeof body.run_id).toBe('string')
    expect(syncRuns()).toEqual([{ trigger_type: 'preview', status: 'previewed', actor_id: admin.userId, claimed_school_date: null }])
    const gemini = upstream.mock.calls.find(([input]) => String(input).includes('generativelanguage'))
    expect(new Headers((gemini?.[1] as RequestInit | undefined)?.headers).get('x-goog-api-key')).toBe('gemini-key')
  })

  it('answers 503 with the unavailable body when Gemini is not configured, after recording the failed run', async () => {
    harness = createWorkerHarness({ GEMINI_API_KEY: undefined })
    const admin = harness.user('admin@example.com', { admin: true })
    const response = await post('/functions/bell-schedule-sync', { token: admin.token, body: {} })
    expect(response?.status).toBe(503)
    expect(await response?.json()).toEqual({ error: 'gemini_not_configured', message: 'The Gemini API key is not configured.' })
    expect(syncRuns()).toEqual([{ trigger_type: 'manual', status: 'failed', actor_id: admin.userId, claimed_school_date: null }])
  })

  it('rejects other methods, unknown functions and oversized bodies without crashing', async () => {
    const get = await post('/functions/bell-schedule-sync', { method: 'GET' })
    expect(get?.status).toBe(405)
    expect(get?.headers.get('Allow')).toBe('POST')
    expect((await post('/functions/no-such-function', { body: {} }))?.status).toBe(404)
    expect(await post('/functionsx/bell-schedule-sync', { body: {} })).toBeNull()
    const large = await post('/functions/bell-schedule-sync', { body: { padding: 'x'.repeat(20 * 1024) } })
    expect(large?.status).toBe(413)
    expect(await large?.json()).toMatchObject({ error: 'payload_too_large' })
    expect(recordedIssues(harness.db)).toEqual([])
  })

  it('turns a crash into the function unavailable response and an edge_function issue', async () => {
    FUNCTIONS['crash-test'] = {
      methods: ['POST'],
      unavailable: { error: 'crash_test_unavailable', message: 'Unavailable.' },
      handle: async () => { throw new TypeError('Cannot read properties of undefined (reading "id")') },
    }
    try {
      const response = await post('/functions/crash-test', { body: {} })
      expect(response?.status).toBe(503)
      expect(await response?.json()).toEqual({ error: 'crash_test_unavailable', message: 'Unavailable.' })
      expect(response?.headers.get('Access-Control-Allow-Origin')).toBe(ORIGIN)
      await Promise.all(pending)
      expect(recordedIssues(harness.db)).toEqual([expect.objectContaining({
        source: 'edge_function',
        culprit: 'crash-test',
        title: 'TypeError: Cannot read properties of undefined (reading "id")',
        fingerprint: expect.stringMatching(/^fn-[0-9a-f]{14}$/),
        event: expect.objectContaining({
          tags: { function: 'crash-test', runtime: 'workerd' },
          context: expect.objectContaining({ function: 'crash-test', release: 'test-release', environment: 'production' }),
        }),
      })])
    } finally {
      delete FUNCTIONS['crash-test']
    }
  })
})

describe('scheduled newsletter sync', () => {
  it('skips scheduled writes during a data transfer', async () => {
    harness.env.MAINTENANCE_MODE = 'on'
    await runScheduled(CRON.everyFiveMinutes, harness.env)
    await runScheduled(CRON.daily, harness.env)
    expect(harness.calls).toEqual([])
    expect(harness.bucket.operations).toEqual([])
  })
  it('runs once when due, applies the extraction, and is not due again the same day', async () => {
    harness.db.run('UPDATE school_year_settings SET sync_enabled = 1, sync_time = ? WHERE singleton = 1', '06:00:00')

    await runScheduled(CRON.everyFiveMinutes, harness.env)
    expect(syncRuns()).toEqual([{ trigger_type: 'scheduled', status: 'succeeded', actor_id: null, claimed_school_date: '2026-08-24' }])
    expect(harness.db.all('SELECT school_date, campus, day_type, source FROM school_day_assignments WHERE school_date IN (?, ?) ORDER BY school_date, campus', '2026-08-24', '2026-08-25'))
      .toEqual(expect.arrayContaining([
        expect.objectContaining({ school_date: '2026-08-24', day_type: 'A' }),
        expect.objectContaining({ school_date: '2026-08-25', day_type: 'B' }),
      ]))

    harness.calls.length = 0
    upstream.mockClear()
    vi.setSystemTime(new Date('2026-08-24T10:04:00.000Z'))
    await runScheduled(CRON.everyFiveMinutes, harness.env)
    expect(harness.calls.map((call) => [call.method, call.args[0]])).toEqual([['callInternal', 'is_bell_schedule_sync_due']])
    expect(upstream).not.toHaveBeenCalled()
    expect(syncRuns()).toHaveLength(1)
  })

  it('does nothing outside the sync window or while sync is disabled', async () => {
    await runScheduled(CRON.everyFiveMinutes, harness.env)
    harness.db.run('UPDATE school_year_settings SET sync_enabled = 1, sync_time = ? WHERE singleton = 1', '07:00:00')
    await runScheduled(CRON.everyFiveMinutes, harness.env)
    expect(syncRuns()).toEqual([])
    expect(upstream).not.toHaveBeenCalled()
  })

  it('reports a failing due check as a bell-schedule-sync issue and logs the cron failure', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    // Function loggers write every level to console.log with a `level` field, as the Edge Function logger did.
    const logs = vi.spyOn(console, 'log').mockImplementation(() => undefined)
    // The due check fails; the issue report (a separate call) still reaches the database.
    const original = harness.backend.callInternal.bind(harness.backend)
    vi.spyOn(harness.backend, 'callInternal').mockImplementation((name, args) => {
      if (name === 'is_bell_schedule_sync_due') throw new RangeError('due check failed')
      return original(name, args)
    })

    await runScheduled(CRON.everyFiveMinutes, harness.env)

    expect(logs.mock.calls.map(([line]) => JSON.parse(String(line)) as Record<string, unknown>))
      .toEqual(expect.arrayContaining([expect.objectContaining({ level: 'error', event: 'scheduled_run_failed', function: 'bell-schedule-sync', error_name: 'RangeError' })]))
    expect(errors.mock.calls.map(([line]) => JSON.parse(String(line)).event)).toEqual(['cron_job_failed'])
    expect(recordedIssues(harness.db)).toEqual([expect.objectContaining({ source: 'edge_function', culprit: 'bell-schedule-sync', title: 'RangeError: due check failed' })])
  })
})

import { describe, expect, it } from 'vitest'
import { ApiScheduleEngineStore, apiTimeoutFromEnvironment, normalizeApiUrl, ScheduleShareApiError, type FetchFunction } from '../src/api-store.js'

const KEY = 'sk_test_never_logged_0123456789'

interface Call {
  url: string
  init: RequestInit
}

function fakeFetch(respond: (call: Call) => Response | Promise<Response>): { fetch: FetchFunction; calls: Call[] } {
  const calls: Call[] = []
  return {
    calls,
    fetch: async (url, init) => {
      const call = { url, init }
      calls.push(call)
      return respond(call)
    },
  }
}

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })

describe('ScheduleShare API store', () => {
  it('posts the parameters to /rpc/<function> with the service key header', async () => {
    const fake = fakeFetch(() => json(200, [{ job_id: 'job-1', user_id: 'user-1', email_notification: true, attempt_count: 2, claimed_at: '2026-11-27T10:00:00.000Z' }]))
    const store = new ApiScheduleEngineStore('https://api.example.test/base/', KEY, { fetch: fake.fetch })
    const claimed = await store.claimNext('laptop')

    expect(claimed).toEqual({ jobId: 'job-1', userId: 'user-1', emailNotification: true, attemptCount: 2, claimedAt: '2026-11-27T10:00:00.000Z' })
    expect(fake.calls).toHaveLength(1)
    expect(fake.calls[0].url).toBe('https://api.example.test/base/rpc/claim_next_schedule_engine_job')
    expect(fake.calls[0].init.method).toBe('POST')
    expect(new Headers(fake.calls[0].init.headers).get('X-Service-Key')).toBe(KEY)
    expect(new Headers(fake.calls[0].init.headers).get('Authorization')).toBeNull()
    expect(JSON.parse(String(fake.calls[0].init.body))).toEqual({ p_worker_id: 'laptop' })
    expect(fake.calls[0].init.signal).toBeInstanceOf(AbortSignal)
  })

  it('maps every store method to its function and parameters', async () => {
    const results: Record<string, unknown> = {
      claim_next_schedule_engine_job: [],
      list_schedule_engine_jobs_for_worker: [{ id: 'job-1', status: 'queued' }],
      get_schedule_engine_worker_input: { job: {}, user: {}, current_schedule: [], source_courses: [], replacement_courses: [], available_sections: [] },
    }
    const fake = fakeFetch((call) => json(200, results[call.url.split('/rpc/')[1]] ?? null))
    const store = new ApiScheduleEngineStore('http://127.0.0.1:8787', KEY, { fetch: fake.fetch })

    expect(await store.claimNext('w')).toBeNull()
    expect(await store.listJobs(5)).toEqual([{ id: 'job-1', status: 'queued' }])
    await store.getWorkerInput('job-1', 'w')
    await store.complete('job-1', 'w', { results: [], no_valid_schedule_reason: 'Nothing fits.' })
    await store.fail('job-1', 'w', 'boom')
    await store.recordNotification('job-1', 'w', { status: 'failed', errorMessage: 'SMTP refused' })
    await store.reportIssue({ message: 'x' } as never)

    const sent = fake.calls.map((call) => [call.url.split('/rpc/')[1], JSON.parse(String(call.init.body))])
    expect(sent).toEqual([
      ['claim_next_schedule_engine_job', { p_worker_id: 'w' }],
      ['list_schedule_engine_jobs_for_worker', { p_limit: 5 }],
      ['get_schedule_engine_worker_input', { p_job_id: 'job-1', p_worker_id: 'w' }],
      ['complete_schedule_engine_job', { p_job_id: 'job-1', p_worker_id: 'w', p_results: [], p_no_valid_schedule_reason: 'Nothing fits.' }],
      ['fail_schedule_engine_job', { p_job_id: 'job-1', p_worker_id: 'w', p_error_message: 'boom' }],
      ['record_schedule_engine_notification', { p_job_id: 'job-1', p_worker_id: 'w', p_sent: false, p_error_message: 'SMTP refused' }],
      ['service_report_app_issue', { p_event: { message: 'x' }, p_source: 'schedule_engine' }],
    ])
  })

  it('surfaces the API error code and message without the key', async () => {
    const fake = fakeFetch(() => json(403, { code: '42501', message: 'schedule_engine_job_not_claimed_by_worker', details: null, hint: null }))
    const store = new ApiScheduleEngineStore('https://api.example.test', KEY, { fetch: fake.fetch })
    const failure = await store.fail('job-1', 'w', 'boom').catch((caught: unknown) => caught)

    expect(failure).toBeInstanceOf(ScheduleShareApiError)
    expect(failure).toMatchObject({ message: 'schedule_engine_job_not_claimed_by_worker', code: '42501', status: 403, functionName: 'fail_schedule_engine_job' })
    expect(JSON.stringify(failure)).not.toContain(KEY)
    expect(String((failure as Error).stack)).not.toContain(KEY)
  })

  it('reports transport failures, non-JSON answers and malformed results generically', async () => {
    const offline = new ApiScheduleEngineStore('https://api.example.test', KEY, { fetch: async () => { throw new TypeError(`fetch failed for ${KEY}`) } })
    // The transport's own message (which could echo request details) is not passed on.
    await expect(offline.listJobs()).rejects.toThrow(/^ScheduleShare API call list_schedule_engine_jobs_for_worker could not be completed\.$/)

    const html = new ApiScheduleEngineStore('https://api.example.test', KEY, { fetch: async () => new Response('<html>bad gateway</html>', { status: 502 }) })
    await expect(html.listJobs()).rejects.toThrow('returned a non-JSON response (HTTP 502)')

    const wrongShape = new ApiScheduleEngineStore('https://api.example.test', KEY, { fetch: async () => json(200, { job: {} }) })
    await expect(wrongShape.getWorkerInput('job-1', 'w')).rejects.toThrow('invalid Schedule Engine worker input')
  })

  it('gives up after the timeout', async () => {
    const hanging: FetchFunction = (_url, init) => new Promise((_resolve, reject) => {
      init.signal?.addEventListener('abort', () => reject(init.signal?.reason as Error))
    })
    const store = new ApiScheduleEngineStore('https://api.example.test', KEY, { fetch: hanging, timeoutMs: 1000 })
    await expect(store.claimNext('w')).rejects.toThrow('ScheduleShare API call claim_next_schedule_engine_job timed out after 1000 ms.')
  })

  it('refuses to send the key over plain HTTP or to a URL with credentials', () => {
    expect(normalizeApiUrl('https://api.example.test/')).toBe('https://api.example.test')
    expect(normalizeApiUrl('http://localhost:8787')).toBe('http://localhost:8787')
    expect(() => normalizeApiUrl('http://api.example.test')).toThrow('must use HTTPS')
    expect(() => normalizeApiUrl('https://user:pass@api.example.test')).toThrow('must not contain credentials')
    expect(() => normalizeApiUrl('https://api.example.test/?debug=1')).toThrow('must not contain credentials')
    expect(() => normalizeApiUrl('api.example.test')).toThrow('absolute URL')
    expect(() => new ApiScheduleEngineStore('https://api.example.test', '  ')).toThrow('SCHEDULESHARE_SERVICE_KEY is required.')
  })

  it('bounds the configured timeout', () => {
    expect(apiTimeoutFromEnvironment(undefined)).toBe(30_000)
    expect(apiTimeoutFromEnvironment('5000')).toBe(5000)
    expect(apiTimeoutFromEnvironment('10')).toBe(30_000)
    expect(apiTimeoutFromEnvironment('999999')).toBe(30_000)
    expect(apiTimeoutFromEnvironment('soon')).toBe(30_000)
  })
})

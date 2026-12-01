import type { WorkerIssueEvent } from './observability.js'
import type { ClaimedScheduleEngineJob, NotificationDelivery, PredictionOutcome, ScheduleEngineInput, ScheduleEngineStore, WorkerJobSummary } from './types.js'

/**
 * The queue store, backed by the ScheduleShare API (`cloudflare/api-worker`).
 * Every call is `POST <api>/rpc/<function>` with the JSON object of `p_*`
 * parameters and the server key in `X-Service-Key`. A success returns the
 * function's JSON result; a failure returns `{ code, message, details, hint }`
 * with a 4xx status.
 *
 * The key is only ever placed in that header. Errors carry the function name
 * and the API's error code and message, never the key, the request body, or
 * any student data.
 */

/** Default and maximum time one API call may take. */
export const DEFAULT_API_TIMEOUT_MS = 30_000
const MAX_API_TIMEOUT_MS = 120_000
/** The largest response accepted (worker input for a large school is well under this). */
const MAX_RESPONSE_BYTES = 8 * 1024 * 1024

export type FetchFunction = (input: string, init: RequestInit) => Promise<Response>

export interface ApiStoreOptions {
  /** Per-call timeout in milliseconds (1 second to 2 minutes). */
  timeoutMs?: number
  /** Injected for tests; defaults to the global `fetch`. */
  fetch?: FetchFunction
}

/** A failure reported by the API (`{ code, message }`) or by the transport. */
export class ScheduleShareApiError extends Error {
  constructor(
    message: string,
    readonly functionName: string,
    readonly code: string | null,
    readonly status: number | null,
  ) {
    super(message)
    this.name = 'ScheduleShareApiError'
  }
}

function recordFrom(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null
}

function firstRecord(value: unknown): Record<string, unknown> | null {
  if (Array.isArray(value)) return recordFrom(value[0])
  return recordFrom(value)
}

function assertWorkerInput(value: unknown): ScheduleEngineInput {
  const row = recordFrom(value)
  if (!row || !recordFrom(row.job) || !recordFrom(row.user) || !Array.isArray(row.current_schedule) || !Array.isArray(row.source_courses) || !Array.isArray(row.replacement_courses) || !Array.isArray(row.available_sections)) {
    throw new Error('The ScheduleShare API returned an invalid Schedule Engine worker input.')
  }
  return row as unknown as ScheduleEngineInput
}

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]'])

/**
 * Validates the API base URL. The service key must not travel in clear text,
 * so plain HTTP is accepted only for a local development server.
 */
export function normalizeApiUrl(value: string): string {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    throw new Error('SCHEDULESHARE_API_URL must be an absolute URL.')
  }
  if (url.username || url.password || url.search || url.hash) throw new Error('SCHEDULESHARE_API_URL must not contain credentials, a query, or a fragment.')
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname))) {
    throw new Error('SCHEDULESHARE_API_URL must use HTTPS (plain HTTP is allowed only for localhost).')
  }
  return url.toString().replace(/\/+$/, '')
}

/** Reads `SCHEDULESHARE_API_TIMEOUT_MS`, falling back to the default when it is unset or out of range. */
export function apiTimeoutFromEnvironment(value: string | undefined): number {
  const parsed = Number(value?.trim())
  return Number.isInteger(parsed) && parsed >= 1000 && parsed <= MAX_API_TIMEOUT_MS ? parsed : DEFAULT_API_TIMEOUT_MS
}

async function readBoundedText(response: Response): Promise<string> {
  const declared = Number(response.headers.get('content-length'))
  if (Number.isFinite(declared) && declared > MAX_RESPONSE_BYTES) throw new Error('response too large')
  const text = await response.text()
  if (text.length > MAX_RESPONSE_BYTES) throw new Error('response too large')
  return text
}

export class ApiScheduleEngineStore implements ScheduleEngineStore {
  private readonly baseUrl: string
  private readonly timeoutMs: number
  private readonly fetchFunction: FetchFunction

  constructor(apiUrl: string, private readonly serviceKey: string, options: ApiStoreOptions = {}) {
    if (!serviceKey.trim()) throw new Error('SCHEDULESHARE_SERVICE_KEY is required.')
    this.baseUrl = normalizeApiUrl(apiUrl)
    this.timeoutMs = Math.min(Math.max(options.timeoutMs ?? DEFAULT_API_TIMEOUT_MS, 1000), MAX_API_TIMEOUT_MS)
    this.fetchFunction = options.fetch ?? ((input, init) => fetch(input, init))
  }

  private async rpc(name: string, args: Record<string, unknown>): Promise<unknown> {
    let response: Response
    let text: string
    try {
      response = await this.fetchFunction(`${this.baseUrl}/rpc/${name}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'X-Service-Key': this.serviceKey },
        body: JSON.stringify(args),
        signal: AbortSignal.timeout(this.timeoutMs),
        redirect: 'error',
      })
      text = await readBoundedText(response)
    } catch (caught) {
      const timedOut = caught instanceof Error && (caught.name === 'TimeoutError' || caught.name === 'AbortError')
      throw new ScheduleShareApiError(
        timedOut ? `ScheduleShare API call ${name} timed out after ${this.timeoutMs} ms.` : `ScheduleShare API call ${name} could not be completed.`,
        name, null, null,
      )
    }
    let body: unknown = null
    if (text.trim() !== '') {
      try {
        body = JSON.parse(text)
      } catch {
        throw new ScheduleShareApiError(`ScheduleShare API call ${name} returned a non-JSON response (HTTP ${response.status}).`, name, null, response.status)
      }
    }
    if (!response.ok) {
      const error = recordFrom(body)
      const code = typeof error?.code === 'string' ? error.code : null
      const message = typeof error?.message === 'string' && error.message ? error.message : `HTTP ${response.status}`
      throw new ScheduleShareApiError(message, name, code, response.status)
    }
    return body
  }

  async listJobs(limit = 100): Promise<WorkerJobSummary[]> {
    const data = await this.rpc('list_schedule_engine_jobs_for_worker', { p_limit: limit })
    if (!Array.isArray(data)) throw new Error('The ScheduleShare API returned an invalid Schedule Engine job list.')
    return data as WorkerJobSummary[]
  }

  /** Sends a failure to the first-party issue store (service key only). */
  async reportIssue(event: WorkerIssueEvent): Promise<void> {
    await this.rpc('service_report_app_issue', { p_event: event, p_source: 'schedule_engine' })
  }

  async claimNext(workerId: string): Promise<ClaimedScheduleEngineJob | null> {
    const row = firstRecord(await this.rpc('claim_next_schedule_engine_job', { p_worker_id: workerId }))
    if (!row) return null
    return {
      jobId: String(row.job_id),
      userId: String(row.user_id),
      emailNotification: Boolean(row.email_notification),
      attemptCount: Number(row.attempt_count),
      claimedAt: String(row.claimed_at),
    }
  }

  async getWorkerInput(jobId: string, workerId: string): Promise<ScheduleEngineInput> {
    return assertWorkerInput(await this.rpc('get_schedule_engine_worker_input', { p_job_id: jobId, p_worker_id: workerId }))
  }

  async complete(jobId: string, workerId: string, outcome: PredictionOutcome): Promise<void> {
    await this.rpc('complete_schedule_engine_job', {
      p_job_id: jobId,
      p_worker_id: workerId,
      p_results: outcome.results,
      p_no_valid_schedule_reason: outcome.no_valid_schedule_reason,
    })
  }

  async fail(jobId: string, workerId: string, errorMessage: string): Promise<void> {
    await this.rpc('fail_schedule_engine_job', { p_job_id: jobId, p_worker_id: workerId, p_error_message: errorMessage })
  }

  async recordNotification(jobId: string, workerId: string, delivery: Exclude<NotificationDelivery, { status: 'not_configured' }>): Promise<void> {
    await this.rpc('record_schedule_engine_notification', {
      p_job_id: jobId,
      p_worker_id: workerId,
      p_sent: delivery.status === 'sent',
      p_error_message: delivery.errorMessage,
    })
  }
}

export function createScheduleEngineStore(apiUrl: string, serviceKey: string, options: ApiStoreOptions = {}): ApiScheduleEngineStore {
  return new ApiScheduleEngineStore(apiUrl, serviceKey, options)
}

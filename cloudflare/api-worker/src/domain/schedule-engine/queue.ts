import type { Ctx } from '../../core/context'
import { raise, SqlState } from '../../core/errors'
import { charLength, trimSpaces } from '../../core/normalize'
import { bool } from '../../core/values'
import { updateScheduleEngineJob, type ScheduleEngineJobRow } from '../../tables/scheduleEngineJobs'
import { jsonbField, jsonbFieldText, jsonbTypeof, type JsonObject } from './jsonb'
import { clampLimit, scheduleEngineJobPayload } from './payload'

/**
 * The laptop worker's side of the queue. These were `security definer`
 * functions granted only to `service_role`; the worker calls them over HTTP
 * with the service key. There is no lease expiry in the database: a job
 * stays `processing` until its worker completes or fails it.
 */

/** `nullif(trim(value), '')`. */
function blankToNullTrimmed(value: string | null): string | null {
  if (value === null) return null
  const trimmed = trimSpaces(value)
  return trimmed === '' ? null : trimmed
}

/** `left(text, length)`, counted in characters. */
function leftChars(value: string, length: number): string {
  return charLength(value) <= length ? value : [...value].slice(0, length).join('')
}

/** The job `jobId` when it is processing and claimed by `workerId` (compared after trimming), else undefined. */
function claimedJob(ctx: Ctx, jobId: string | null, workerId: string | null): ScheduleEngineJobRow | undefined {
  const normalizedWorkerId = blankToNullTrimmed(workerId)
  if (jobId === null || normalizedWorkerId === null) return undefined
  return ctx.db.get<ScheduleEngineJobRow>(
    `SELECT * FROM schedule_engine_jobs WHERE id = ? AND status = 'processing' AND worker_id = ?`,
    jobId, normalizedWorkerId,
  )
}

export interface ClaimedJob {
  job_id: string
  user_id: string
  email_notification: boolean | null
  attempt_count: number
  claimed_at: string | null
}

/** `public.claim_next_schedule_engine_job(p_worker_id)`: moves the oldest queued job to `processing` for this worker. */
export function claimNextScheduleEngineJob(ctx: Ctx, workerId: string | null): ClaimedJob[] {
  const normalizedWorkerId = blankToNullTrimmed(workerId)
  if (normalizedWorkerId === null || charLength(normalizedWorkerId) > 200) raise(SqlState.check, 'schedule_engine_worker_id_invalid')
  const next = ctx.db.value<string>(`SELECT id FROM schedule_engine_jobs WHERE status = 'queued' ORDER BY created_at, id LIMIT 1`)
  if (next === undefined) return []
  const old = ctx.db.get<ScheduleEngineJobRow>('SELECT * FROM schedule_engine_jobs WHERE id = ?', next) as ScheduleEngineJobRow
  const job = updateScheduleEngineJob(ctx, next, {
    status: 'processing', worker_id: normalizedWorkerId, attempt_count: old.attempt_count + 1,
    claimed_at: ctx.now, processing_started_at: ctx.now, heartbeat_at: ctx.now,
    completed_at: null, failed_at: null, error_message: null,
  }) as ScheduleEngineJobRow
  return [{
    job_id: job.id, user_id: job.user_id, email_notification: bool(job.email_notification),
    attempt_count: job.attempt_count, claimed_at: job.claimed_at,
  }]
}

/** `public.heartbeat_schedule_engine_job(p_job_id, p_worker_id)`: true while the worker still holds the job, otherwise null. */
export function heartbeatScheduleEngineJob(ctx: Ctx, jobId: string | null, workerId: string | null): true | null {
  const job = claimedJob(ctx, jobId, workerId)
  if (!job) return null
  updateScheduleEngineJob(ctx, job.id, { heartbeat_at: ctx.now })
  return true
}

const SEARCH_STAGES = ['direct_replacement', 'one_collateral_change', 'displacement_chain']

/**
 * The per-result check of `complete_schedule_engine_job`. In SQL this was one
 * OR of conditions, where a missing member makes its condition NULL rather
 * than true; a result therefore fails only on a condition that is true.
 */
function resultIsInvalid(result: unknown): boolean {
  if (jsonbTypeof(result) !== 'object') return true
  const schedule = jsonbField(result, 'schedule')
  const scheduleType = jsonbTypeof(schedule)
  if (scheduleType !== null && scheduleType !== 'array') return true
  if (Array.isArray(schedule) && schedule.length === 0) return true
  const explanationsType = jsonbTypeof(jsonbField(result, 'explanations'))
  if (explanationsType !== null && explanationsType !== 'array') return true
  if (!SEARCH_STAGES.includes(jsonbFieldText(result, 'search_stage') ?? '')) return true
  return !/^[0-9]+$/.test(jsonbFieldText(result, 'collateral_change_count') ?? '')
}

/**
 * `public.complete_schedule_engine_job(p_job_id, p_worker_id, p_results, p_no_valid_schedule_reason)`:
 * stores up to three ranked predictions, or none with an explanation, and
 * completes the job. The three-parameter overload passes a NULL reason.
 *
 * Preserved quirk of the original: a NULL `p_results` passes every count
 * check (they compare NULL) and completes the job with no results.
 */
export function completeScheduleEngineJob(ctx: Ctx, jobId: string | null, workerId: string | null, results: unknown, noValidScheduleReason: string | null): void {
  const resultsType = jsonbTypeof(results ?? undefined)
  if (resultsType !== null && resultsType !== 'array') raise(SqlState.invalidParameter, 'schedule_engine_results_must_be_array')
  const submitted = Array.isArray(results) ? results : []
  const resultCount = Array.isArray(results) ? results.length : null
  const reason = blankToNullTrimmed(noValidScheduleReason)
  if (resultCount !== null && (resultCount > 3 || (resultCount === 0 && reason === null) || (resultCount > 0 && reason !== null))) {
    raise(SqlState.check, 'schedule_engine_result_count_invalid')
  }
  if (reason !== null && charLength(reason) > 4000) raise(SqlState.tooLong, 'schedule_engine_no_solution_reason_too_long')
  if (submitted.some(resultIsInvalid)) raise(SqlState.check, 'schedule_engine_result_invalid')

  const job = claimedJob(ctx, jobId, workerId)
  if (!job) raise(SqlState.forbidden, 'schedule_engine_job_not_claimed_by_worker')

  ctx.db.run('DELETE FROM schedule_engine_results WHERE job_id = ?', job.id)
  submitted.forEach((result, index) => {
    ctx.db.run(
      `INSERT INTO schedule_engine_results (id, job_id, "rank", prediction, development_placeholder, created_at) VALUES (?, ?, ?, ?, 0, ?)`,
      ctx.newId(), job.id, index + 1, JSON.stringify(result), ctx.now,
    )
  })
  updateScheduleEngineJob(ctx, job.id, {
    status: 'completed', completed_at: ctx.now, failed_at: null, heartbeat_at: ctx.now,
    error_message: null, no_valid_schedule_reason: reason,
  })
}

/** `public.fail_schedule_engine_job(p_job_id, p_worker_id, p_error_message)`: marks a claimed job as failed. */
export function failScheduleEngineJob(ctx: Ctx, jobId: string | null, workerId: string | null, errorMessage: string | null): void {
  const job = claimedJob(ctx, jobId, workerId)
  if (!job) raise(SqlState.forbidden, 'schedule_engine_job_not_claimed_by_worker')
  updateScheduleEngineJob(ctx, job.id, {
    status: 'failed', failed_at: ctx.now, completed_at: null, heartbeat_at: ctx.now,
    error_message: leftChars(blankToNullTrimmed(errorMessage) ?? 'Schedule Engine processing failed.', 4000),
    no_valid_schedule_reason: null,
  })
}

/**
 * `public.record_schedule_engine_notification(p_job_id, p_worker_id, p_sent, p_error_message)`:
 * records the email outcome for a completed job that asked for one. A NULL
 * `p_sent` counts as a failure, as the original `case when` did.
 */
export function recordScheduleEngineNotification(ctx: Ctx, jobId: string | null, workerId: string | null, sent: boolean | null, errorMessage: string | null): void {
  const normalizedWorkerId = blankToNullTrimmed(workerId)
  const job = jobId === null || normalizedWorkerId === null ? undefined : ctx.db.get<ScheduleEngineJobRow>(
    `SELECT * FROM schedule_engine_jobs WHERE id = ? AND status = 'completed' AND email_notification = 1 AND worker_id = ?`,
    jobId, normalizedWorkerId,
  )
  if (!job) raise(SqlState.forbidden, 'schedule_engine_notification_not_available')
  const delivered = sent === true
  updateScheduleEngineJob(ctx, job.id, {
    notification_status: delivered ? 'sent' : 'failed',
    notification_sent_at: delivered ? ctx.now : null,
    notification_error: delivered ? null : leftChars(blankToNullTrimmed(errorMessage) ?? 'Schedule Engine email notification failed.', 2000),
  })
}

/**
 * `public.list_schedule_engine_jobs_for_worker(p_limit)`: the worker control
 * panel's queue view (processing, then queued, then the rest; oldest first;
 * 1 to 250, default 100), with worker details.
 */
export function listScheduleEngineJobsForWorker(ctx: Ctx, limit: number | null): JsonObject[] {
  return ctx.db.all<ScheduleEngineJobRow>(
    `SELECT * FROM schedule_engine_jobs
     ORDER BY CASE status WHEN 'processing' THEN 0 WHEN 'queued' THEN 1 ELSE 2 END, created_at, id LIMIT ?`,
    clampLimit(limit, 100, 250),
  ).map((job) => scheduleEngineJobPayload(ctx, job, true))
}

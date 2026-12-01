import type { Ctx } from '../../core/context'
import { bool, fromJson } from '../../core/values'
import type { ScheduleEngineJobRow } from '../../tables/scheduleEngineJobs'
import { jsonbStripNulls, type JsonObject } from './jsonb'

/**
 * `private.schedule_engine_job_payload(job, include_worker_details)`: the
 * JSON shape of one job for its owner (`false`) or for administrators and
 * the worker (`true`). Null members are removed at every depth
 * (`jsonb_strip_nulls`), including inside stored predictions.
 */
export function scheduleEngineJobPayload(ctx: Ctx, job: ScheduleEngineJobRow, includeWorkerDetails: boolean): JsonObject {
  const worker = <T>(value: T): T | null => (includeWorkerDetails ? value : null)
  return jsonbStripNulls<JsonObject>({
    id: job.id,
    user_id: worker(job.user_id),
    user_name: includeWorkerDetails ? ctx.db.value<string>('SELECT full_name FROM profiles WHERE id = ?', job.user_id) ?? null : null,
    status: job.status,
    email_notification: bool(job.email_notification),
    notification_status: job.notification_status,
    notification_sent_at: job.notification_sent_at,
    notification_error: worker(job.notification_error),
    worker_id: worker(job.worker_id),
    attempt_count: worker(job.attempt_count),
    queued_at: job.queued_at,
    claimed_at: worker(job.claimed_at),
    processing_started_at: job.processing_started_at,
    heartbeat_at: worker(job.heartbeat_at),
    completed_at: job.completed_at,
    failed_at: job.failed_at,
    cancelled_at: job.cancelled_at,
    error_message: job.error_message,
    no_valid_schedule_reason: job.no_valid_schedule_reason,
    created_at: job.created_at,
    updated_at: job.updated_at,
    source_courses: ctx.db.all<{ position: number; enrollment_id: string; course_id: string; course_name: string }>(
      `SELECT "position" AS position, enrollment_id, current_course_name_id AS course_id, current_course_name AS course_name
       FROM schedule_engine_replacements WHERE job_id = ? ORDER BY "position"`,
      job.id,
    ),
    replacement_courses: ctx.db.all<{ position: number; course_id: string; course_name: string }>(
      `SELECT "position" AS position, course_name_id AS course_id, course_name
       FROM schedule_engine_replacement_courses WHERE job_id = ? ORDER BY "position"`,
      job.id,
    ),
    results: ctx.db.all<{ rank: number; prediction: string; development_placeholder: number }>(
      'SELECT "rank" AS rank, prediction, development_placeholder FROM schedule_engine_results WHERE job_id = ? ORDER BY "rank"',
      job.id,
    ).map((result) => ({
      rank: result.rank,
      prediction: fromJson(result.prediction),
      development_placeholder: bool(result.development_placeholder),
    })),
  })
}

/** `least(greatest(coalesce(p_limit, fallback), 1), maximum)`. */
export function clampLimit(limit: number | null, fallback: number, maximum: number): number {
  return Math.min(Math.max(limit ?? fallback, 1), maximum)
}

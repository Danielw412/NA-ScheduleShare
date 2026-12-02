import type { Ctx } from '../core/context'
import { writeEventLog } from '../core/eventLog'

/**
 * Write helpers for `schedule_engine_jobs`. Every insert and update of this
 * table goes through here, because this is where the original table triggers
 * live:
 *
 *  - `schedule_engine_jobs_set_updated_at` (BEFORE UPDATE)
 *  - `capture_schedule_engine_job_event` (AFTER UPDATE OF status, notification_status)
 *
 * The child tables (`schedule_engine_results`, `schedule_engine_replacements`,
 * `schedule_engine_replacement_courses`) had no triggers.
 */

export type ScheduleEngineJobStatus = 'queued' | 'processing' | 'cancelled' | 'completed' | 'failed'
export type ScheduleEngineNotificationStatus = 'not_requested' | 'pending' | 'sent' | 'failed'

export interface ScheduleEngineJobRow {
  id: string
  user_id: string
  status: ScheduleEngineJobStatus
  email_notification: number
  notification_status: ScheduleEngineNotificationStatus
  notification_sent_at: string | null
  notification_error: string | null
  worker_id: string | null
  attempt_count: number
  queued_at: string
  claimed_at: string | null
  processing_started_at: string | null
  heartbeat_at: string | null
  completed_at: string | null
  failed_at: string | null
  error_message: string | null
  created_at: string
  updated_at: string
  cancelled_at: string | null
  no_valid_schedule_reason: string | null
}

/** The columns an UPDATE may change (everything but the key, owner, and creation timestamps). */
export type ScheduleEngineJobPatch = Partial<Omit<ScheduleEngineJobRow, 'id' | 'user_id' | 'created_at' | 'updated_at' | 'queued_at'>>

const UPDATABLE_COLUMNS = [
  'status', 'email_notification', 'notification_status', 'notification_sent_at', 'notification_error', 'worker_id',
  'attempt_count', 'claimed_at', 'processing_started_at', 'heartbeat_at', 'completed_at', 'failed_at', 'error_message',
  'cancelled_at', 'no_valid_schedule_reason',
] as const satisfies readonly (keyof ScheduleEngineJobPatch)[]

export function getScheduleEngineJob(ctx: Ctx, id: string): ScheduleEngineJobRow | undefined {
  return ctx.db.get<ScheduleEngineJobRow>('SELECT * FROM schedule_engine_jobs WHERE id = ?', id)
}

/** Queues a new job for `userId` and returns its id. */
export function insertScheduleEngineJob(ctx: Ctx, input: { userId: string; emailNotification: boolean }): string {
  const id = ctx.newId()
  ctx.db.run(
    `INSERT INTO schedule_engine_jobs (id, user_id, status, email_notification, notification_status, attempt_count, queued_at, created_at, updated_at)
     VALUES (?, ?, 'queued', ?, ?, 0, ?, ?, ?)`,
    id, input.userId, input.emailNotification ? 1 : 0, input.emailNotification ? 'pending' : 'not_requested', ctx.now, ctx.now, ctx.now,
  )
  return id
}

/**
 * Updates one job and returns the new row, or undefined when it does not
 * exist. Only the keys present in `patch` are written; `updated_at` is set
 * as the BEFORE UPDATE trigger did, and the lifecycle events are logged.
 */
export function updateScheduleEngineJob(ctx: Ctx, id: string, patch: ScheduleEngineJobPatch): ScheduleEngineJobRow | undefined {
  const old = getScheduleEngineJob(ctx, id)
  if (!old) return undefined
  const next: ScheduleEngineJobRow = { ...old }
  for (const column of UPDATABLE_COLUMNS) {
    if (patch[column] !== undefined) Object.assign(next, { [column]: patch[column] })
  }
  next.updated_at = ctx.now
  ctx.db.run(
    `UPDATE schedule_engine_jobs SET ${UPDATABLE_COLUMNS.map((column) => `${column} = ?`).join(', ')}, updated_at = ? WHERE id = ?`,
    ...UPDATABLE_COLUMNS.map((column) => next[column]), next.updated_at, id,
  )
  captureScheduleEngineJobEvent(ctx, old, next)
  return next
}

const LIFECYCLE_EVENTS: Partial<Record<ScheduleEngineJobStatus, string>> = {
  processing: 'schedule_engine_processing_started',
  completed: 'schedule_engine_processing_completed',
  failed: 'schedule_engine_processing_failed',
  cancelled: 'schedule_engine_request_cancelled',
}

/** `private.capture_schedule_engine_job_event()`: the AFTER UPDATE trigger. */
function captureScheduleEngineJobEvent(ctx: Ctx, old: ScheduleEngineJobRow, next: ScheduleEngineJobRow): void {
  if (next.status !== old.status) {
    const lifecycleEvent = LIFECYCLE_EVENTS[next.status]
    if (lifecycleEvent !== undefined) {
      const completed = next.status === 'completed'
      // jsonb_strip_nulls: the completion-only keys are absent for other statuses.
      const metadata: Record<string, unknown> = { status: next.status, attempt_count: next.attempt_count }
      if (completed) {
        metadata.result_count = ctx.db.value<number>('SELECT count(*) FROM schedule_engine_results WHERE job_id = ?', next.id) ?? 0
        metadata.valid_schedule_found = next.no_valid_schedule_reason === null
      }
      writeEventLog(ctx, {
        category: 'audit', name: lifecycleEvent,
        actorId: next.status === 'cancelled' ? next.user_id : null,
        subjectId: next.user_id, targetType: 'schedule_engine_job', targetId: next.id,
        result: next.status === 'failed' ? 'failed' : 'succeeded',
        metadata,
      })
    }
  }
  if (next.notification_status !== old.notification_status && (next.notification_status === 'sent' || next.notification_status === 'failed')) {
    const sent = next.notification_status === 'sent'
    writeEventLog(ctx, {
      category: 'audit', name: sent ? 'schedule_engine_notification_sent' : 'schedule_engine_notification_failed',
      actorId: null, subjectId: next.user_id, targetType: 'schedule_engine_job', targetId: next.id,
      result: sent ? 'succeeded' : 'failed',
      metadata: { notification_status: next.notification_status },
    })
  }
}

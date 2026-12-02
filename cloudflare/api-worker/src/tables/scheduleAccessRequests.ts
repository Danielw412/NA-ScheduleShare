import type { Ctx } from '../core/context'
import { writeEventLog } from '../core/eventLog'

/**
 * Write helpers for `schedule_access_requests`. Every insert and update goes
 * through here because this is where the table's trigger lives:
 * `schedule_access_requests_capture_event` (AFTER INSERT OR UPDATE ->
 * `private.capture_access_request_event`).
 */

export type AccessRequestStatus = 'pending' | 'approved' | 'declined' | 'canceled'

export interface AccessRequestRow {
  id: string
  requester_id: string
  owner_id: string
  status: AccessRequestStatus
  requester_read_at: string | null
  responded_at: string | null
  created_at: string
  updated_at: string
}

export interface AccessRequestPatch {
  status?: AccessRequestStatus
  requester_read_at?: string | null
  responded_at?: string | null
  updated_at?: string
}

export function getAccessRequest(ctx: Ctx, id: string): AccessRequestRow | undefined {
  return ctx.db.get<AccessRequestRow>('SELECT * FROM schedule_access_requests WHERE id = ?', id)
}

/** Inserts a pending request and returns its id. */
export function insertAccessRequest(ctx: Ctx, input: { requesterId: string; ownerId: string }): string {
  const id = ctx.newId()
  ctx.db.run(
    `INSERT INTO schedule_access_requests (id, requester_id, owner_id, status, created_at, updated_at)
     VALUES (?, ?, ?, 'pending', ?, ?)`,
    id, input.requesterId, input.ownerId, ctx.now, ctx.now,
  )
  captureAccessRequestEvent(ctx, undefined, getAccessRequest(ctx, id) as AccessRequestRow)
  return id
}

/** Updates one request (only the keys present in `patch`) and returns the new row, or undefined when it does not exist. */
export function updateAccessRequest(ctx: Ctx, id: string, patch: AccessRequestPatch): AccessRequestRow | undefined {
  const old = getAccessRequest(ctx, id)
  if (!old) return undefined
  const next: AccessRequestRow = { ...old, ...patch }
  ctx.db.run(
    `UPDATE schedule_access_requests SET status = ?, requester_read_at = ?, responded_at = ?, updated_at = ? WHERE id = ?`,
    next.status, next.requester_read_at, next.responded_at, next.updated_at, id,
  )
  captureAccessRequestEvent(ctx, old, next)
  return next
}

/** `private.capture_access_request_event`. */
function captureAccessRequestEvent(ctx: Ctx, old: AccessRequestRow | undefined, next: AccessRequestRow): void {
  const actorId = ctx.userId
  let eventName: string
  let subjectId: string
  let eventResult: string
  if (old === undefined) {
    eventName = 'schedule_access_requested'
    subjectId = next.owner_id
    eventResult = 'pending'
    ctx.db.run(
      `INSERT INTO user_activity_metrics (user_id, schedule_access_request_count, updated_at) VALUES (?, 1, ?)
       ON CONFLICT (user_id) DO UPDATE SET schedule_access_request_count = schedule_access_request_count + 1, updated_at = excluded.updated_at`,
      next.requester_id, ctx.now,
    )
  } else if (old.status !== next.status) {
    if (next.status === 'approved') return
    if (next.status === 'declined') {
      eventName = 'schedule_access_denied'
      subjectId = next.requester_id
      eventResult = 'denied'
    } else {
      eventName = 'schedule_access_request_cancelled'
      subjectId = next.owner_id
      eventResult = 'cancelled'
    }
  } else {
    return
  }
  const declined = next.status === 'declined'
  writeEventLog(ctx, {
    category: 'audit', name: eventName, actorId, subjectId, targetType: 'schedule_access_request', targetId: next.id,
    result: eventResult,
    metadata: {
      request_id: next.id,
      requester_id: next.requester_id,
      schedule_owner_id: next.owner_id,
      access_type: 'full_schedule',
      allowed: declined ? false : null,
      decided_by: declined ? actorId : null,
    },
  })
}

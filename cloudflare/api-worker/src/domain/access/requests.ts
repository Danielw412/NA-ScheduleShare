import type { Ctx } from '../../core/context'
import { raise, SqlState } from '../../core/errors'
import { isActiveUser, requireActiveUser } from '../../core/guards'
import { revokeAccessGrant, upsertAccessGrant } from '../../tables/scheduleAccessGrants'
import { insertAccessRequest, updateAccessRequest, type AccessRequestRow, type AccessRequestStatus } from '../../tables/scheduleAccessRequests'
import { firstNamePart } from './text'
import { canViewFullSchedule, scheduleAccessReason } from './visibility'

/**
 * Schedule access requests and grants: a student asks to see a private
 * schedule, the owner approves or declines, and owners may allow or remove
 * access directly. Notifications cover incoming requests and answers.
 */

/** The oldest pending request from `requesterId` to `ownerId`, if any. */
function pendingRequestId(ctx: Ctx, requesterId: string, ownerId: string): string | undefined {
  return ctx.db.value<string>(
    `SELECT id FROM schedule_access_requests
     WHERE requester_id = ? AND owner_id = ? AND status = 'pending'
     ORDER BY created_at LIMIT 1`,
    requesterId, ownerId,
  )
}

/** `private.request_schedule_access(target_owner_id)`: returns the new or already pending request id. */
export function requestScheduleAccess(ctx: Ctx, targetOwnerId: string | null): string {
  const actorId = requireActiveUser(ctx)
  if (targetOwnerId === null || targetOwnerId === actorId) raise(SqlState.invalidParameter, 'invalid_schedule_access_target')
  if (!isActiveUser(ctx, targetOwnerId)) raise(SqlState.notFound, 'schedule_access_target_unavailable')
  if (canViewFullSchedule(ctx, actorId, targetOwnerId)) raise(SqlState.forbidden, 'schedule_access_already_available')

  const existing = pendingRequestId(ctx, actorId, targetOwnerId)
  if (existing !== undefined) return existing
  return insertAccessRequest(ctx, { requesterId: actorId, ownerId: targetOwnerId })
}

/** `private.cancel_schedule_access_request(target_owner_id)`: withdraws the caller's pending request. */
export function cancelScheduleAccessRequest(ctx: Ctx, targetOwnerId: string | null): void {
  const actorId = requireActiveUser(ctx)
  const pending = ctx.db.all<{ id: string }>(
    `SELECT id FROM schedule_access_requests WHERE requester_id = ? AND owner_id = ? AND status = 'pending'`,
    actorId, targetOwnerId,
  )
  for (const request of pending) {
    updateAccessRequest(ctx, request.id, { status: 'canceled', responded_at: ctx.now, updated_at: ctx.now })
  }
  if (pending.length === 0) raise(SqlState.notFound, 'schedule_access_request_not_pending')
}

/** `private.respond_schedule_access_request(target_request_id, allow_request)`: the owner approves or declines. */
export function respondScheduleAccessRequest(ctx: Ctx, targetRequestId: string | null, allowRequest: boolean | null): void {
  const actorId = requireActiveUser(ctx)
  const request = ctx.db.get<AccessRequestRow>(
    'SELECT * FROM schedule_access_requests WHERE id = ? AND owner_id = ?',
    targetRequestId, actorId,
  )
  if (!request || request.status !== 'pending') raise(SqlState.notFound, 'schedule_access_request_not_pending')

  // `if allow_request` treats NULL as false, and the status `case` then declines.
  const allow = allowRequest === true
  if (allow) {
    if (!isActiveUser(ctx, request.requester_id)) raise(SqlState.notFound, 'schedule_access_target_unavailable')
    upsertAccessGrant(ctx, actorId, request.requester_id, 'request')
  }
  updateAccessRequest(ctx, request.id, {
    status: allow ? 'approved' : 'declined',
    requester_read_at: null,
    responded_at: ctx.now,
    updated_at: ctx.now,
  })
}

/** `private.allow_schedule_access(target_viewer_id)`: grants access, approving that student's pending request if there is one. */
export function allowScheduleAccess(ctx: Ctx, targetViewerId: string | null): void {
  const actorId = requireActiveUser(ctx)
  if (targetViewerId === null || targetViewerId === actorId) raise(SqlState.invalidParameter, 'invalid_schedule_access_target')
  if (!isActiveUser(ctx, targetViewerId)) raise(SqlState.notFound, 'schedule_access_target_unavailable')

  const pendingId = pendingRequestId(ctx, targetViewerId, actorId)
  upsertAccessGrant(ctx, actorId, targetViewerId, pendingId === undefined ? 'manual' : 'request')
  if (pendingId !== undefined) {
    updateAccessRequest(ctx, pendingId, { status: 'approved', requester_read_at: null, responded_at: ctx.now, updated_at: ctx.now })
  }
}

/** `private.remove_schedule_access(target_viewer_id)`: revokes the caller's active grant to that student, if any. */
export function removeScheduleAccess(ctx: Ctx, targetViewerId: string | null): void {
  const actorId = requireActiveUser(ctx)
  if (targetViewerId === null || targetViewerId === actorId) raise(SqlState.invalidParameter, 'invalid_schedule_access_target')
  revokeAccessGrant(ctx, actorId, targetViewerId)
}

// ------------------------------------------------------------ notifications

export interface ScheduleAccessNotification {
  request_id: string
  kind: 'incoming_request' | 'request_update'
  status: AccessRequestStatus
  student_id: string
  full_name: string
  created_at: string
  updated_at: string
  read: boolean
}

export interface ScheduleAccessNotifications {
  count: number
  notifications: ScheduleAccessNotification[]
}

interface RequestWithName extends AccessRequestRow {
  full_name: string
}

/**
 * `private.get_schedule_access_notifications(result_limit)`: the badge count
 * (pending incoming requests the requester still needs, plus unread answers
 * to the caller's own requests) and the feed (incoming requests first, then
 * answers, each newest first).
 */
export function getScheduleAccessNotifications(ctx: Ctx, resultLimit: number | null): ScheduleAccessNotifications {
  const actorId = requireActiveUser(ctx)
  const limit = Math.min(Math.max(resultLimit ?? 30, 1), 50)

  const incoming = ctx.db.all<RequestWithName>(
    `SELECT request.*, requester.full_name FROM schedule_access_requests request
     JOIN profiles requester ON requester.id = request.requester_id
     WHERE request.owner_id = ? AND request.status = 'pending'`,
    actorId,
  )
  // The count does not require the requester to be active (an inactive requester's reason is 'private').
  const pendingCount = ctx.db.all<{ requester_id: string; owner_id: string }>(
    `SELECT requester_id, owner_id FROM schedule_access_requests WHERE owner_id = ? AND status = 'pending'`,
    actorId,
  ).filter((request) => scheduleAccessReason(ctx, request.requester_id, request.owner_id) === 'private').length
  const unreadAnswers = ctx.db.value<number>(
    `SELECT count(*) FROM schedule_access_requests
     WHERE requester_id = ? AND status IN ('approved', 'declined') AND requester_read_at IS NULL`,
    actorId,
  ) ?? 0

  const incomingItems = incoming
    .filter((request) => isActiveUser(ctx, request.requester_id) && scheduleAccessReason(ctx, request.requester_id, request.owner_id) === 'private')
    .map((request) => ({ sortGroup: 0, sortTime: request.updated_at, item: notification(request, 'incoming_request', request.requester_id, request.full_name, false) }))

  const answers = ctx.db.all<RequestWithName>(
    `SELECT request.*, owner.full_name FROM schedule_access_requests request
     JOIN profiles owner ON owner.id = request.owner_id
     WHERE request.requester_id = ? AND request.status IN ('approved', 'declined')`,
    actorId,
  )
  const answerItems = answers.map((request) => ({
    sortGroup: 1,
    sortTime: request.updated_at,
    item: notification(
      request, 'request_update', request.owner_id,
      canViewFullSchedule(ctx, actorId, request.owner_id) ? request.full_name : firstNamePart(request.full_name),
      request.requester_read_at !== null,
    ),
  }))

  // order by sort_group, sort_time desc limit ...; timestamps compare as ISO strings.
  const feed = [...incomingItems, ...answerItems]
    .sort((left, right) => left.sortGroup - right.sortGroup || (left.sortTime < right.sortTime ? 1 : left.sortTime > right.sortTime ? -1 : 0))
    .slice(0, limit)
    .map((entry) => entry.item)

  return { count: pendingCount + unreadAnswers, notifications: feed }
}

function notification(request: AccessRequestRow, kind: ScheduleAccessNotification['kind'], studentId: string, fullName: string, read: boolean): ScheduleAccessNotification {
  return {
    request_id: request.id,
    kind,
    status: request.status,
    student_id: studentId,
    full_name: fullName,
    created_at: request.created_at,
    updated_at: request.updated_at,
    read,
  }
}

/** `private.mark_schedule_access_notifications_read()`: marks every answer to the caller's requests as read. */
export function markScheduleAccessNotificationsRead(ctx: Ctx): void {
  const actorId = requireActiveUser(ctx)
  const unread = ctx.db.all<{ id: string }>(
    `SELECT id FROM schedule_access_requests
     WHERE requester_id = ? AND status IN ('approved', 'declined') AND requester_read_at IS NULL`,
    actorId,
  )
  for (const request of unread) updateAccessRequest(ctx, request.id, { requester_read_at: ctx.now })
}

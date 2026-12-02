import type { Ctx } from '../core/context'
import { writeEventLog } from '../core/eventLog'

/**
 * Write helpers for `schedule_access_grants`. Every insert and update goes
 * through here because this is where the table's trigger lives:
 * `schedule_access_grants_capture_event` (AFTER INSERT OR UPDATE ->
 * `private.capture_access_grant_event`).
 */

export type GrantedVia = 'manual' | 'request'

export interface AccessGrantRow {
  owner_id: string
  viewer_id: string
  granted_via: GrantedVia
  granted_at: string
  revoked_at: string | null
  updated_at: string
}

export function getAccessGrant(ctx: Ctx, ownerId: string, viewerId: string): AccessGrantRow | undefined {
  return ctx.db.get<AccessGrantRow>('SELECT * FROM schedule_access_grants WHERE owner_id = ? AND viewer_id = ?', ownerId, viewerId)
}

/**
 * `insert ... values (owner, viewer, granted_via, now(), null, now())
 *  on conflict (owner_id, viewer_id) do update set granted_via = excluded.granted_via,
 *  granted_at = excluded.granted_at, revoked_at = null, updated_at = now()`.
 */
export function upsertAccessGrant(ctx: Ctx, ownerId: string, viewerId: string, grantedVia: GrantedVia): AccessGrantRow {
  const old = getAccessGrant(ctx, ownerId, viewerId)
  const next: AccessGrantRow = { owner_id: ownerId, viewer_id: viewerId, granted_via: grantedVia, granted_at: ctx.now, revoked_at: null, updated_at: ctx.now }
  if (old) {
    ctx.db.run(
      'UPDATE schedule_access_grants SET granted_via = ?, granted_at = ?, revoked_at = NULL, updated_at = ? WHERE owner_id = ? AND viewer_id = ?',
      grantedVia, ctx.now, ctx.now, ownerId, viewerId,
    )
  } else {
    ctx.db.run(
      `INSERT INTO schedule_access_grants (owner_id, viewer_id, granted_via, granted_at, revoked_at, updated_at)
       VALUES (?, ?, ?, ?, NULL, ?)`,
      ownerId, viewerId, grantedVia, ctx.now, ctx.now,
    )
  }
  captureAccessGrantEvent(ctx, old, next)
  return next
}

/** Revokes an active grant (`set revoked_at = now(), updated_at = now() where ... and revoked_at is null`). Returns whether a row changed. */
export function revokeAccessGrant(ctx: Ctx, ownerId: string, viewerId: string): boolean {
  const old = getAccessGrant(ctx, ownerId, viewerId)
  if (!old || old.revoked_at !== null) return false
  const next: AccessGrantRow = { ...old, revoked_at: ctx.now, updated_at: ctx.now }
  ctx.db.run(
    'UPDATE schedule_access_grants SET revoked_at = ?, updated_at = ? WHERE owner_id = ? AND viewer_id = ?',
    next.revoked_at, next.updated_at, ownerId, viewerId,
  )
  captureAccessGrantEvent(ctx, old, next)
  return true
}

/** `private.capture_access_grant_event`. */
function captureAccessGrantEvent(ctx: Ctx, old: AccessGrantRow | undefined, next: AccessGrantRow): void {
  const actorId = ctx.userId
  const targetId = `${next.owner_id}:${next.viewer_id}`
  if (old === undefined || (old.revoked_at !== null && next.revoked_at === null)) {
    let requestId: string | null = null
    if (next.granted_via === 'request') {
      requestId = ctx.db.value<string>(
        `SELECT id FROM schedule_access_requests
         WHERE owner_id = ? AND requester_id = ? AND status = 'pending'
         ORDER BY created_at LIMIT 1`,
        next.owner_id, next.viewer_id,
      ) ?? null
    }
    writeEventLog(ctx, {
      category: 'audit', name: 'schedule_access_allowed', actorId, subjectId: next.viewer_id,
      targetType: 'schedule_access_grant', targetId, result: 'allowed',
      metadata: {
        request_id: requestId,
        requester_id: next.viewer_id,
        schedule_owner_id: next.owner_id,
        access_type: 'full_schedule',
        allowed: true,
        decided_by: actorId,
        granted_via: next.granted_via,
      },
    })
  } else if (old.revoked_at === null && next.revoked_at !== null) {
    writeEventLog(ctx, {
      category: 'audit', name: 'schedule_access_revoked', actorId, subjectId: next.viewer_id,
      targetType: 'schedule_access_grant', targetId, result: 'revoked',
      metadata: {
        viewer_id: next.viewer_id,
        owner_id: next.owner_id,
        access_type: 'full_schedule',
        granted_via: next.granted_via,
      },
    })
  }
}

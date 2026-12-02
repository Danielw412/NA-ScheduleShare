import type { Ctx } from '../core/context'
import { writeEventLog } from '../core/eventLog'

/**
 * Write helpers for `account_moderation` (suspension and deletion state).
 * Ports the table's triggers: `moderation_set_updated_at` and
 * `account_moderation_capture_event`.
 */

export interface ModerationRow {
  user_id: string
  suspended_at: string | null
  suspended_by: string | null
  suspension_reason: string | null
  deleted_at: string | null
  updated_at: string
}

export interface ModerationPatch {
  suspended_at?: string | null
  suspended_by?: string | null
  suspension_reason?: string | null
  deleted_at?: string | null
}

export function getModeration(ctx: Ctx, userId: string): ModerationRow | undefined {
  return ctx.db.get<ModerationRow>('SELECT * FROM account_moderation WHERE user_id = ?', userId)
}

/** Creates the moderation row for a new account (no-op when it exists). */
export function insertModeration(ctx: Ctx, userId: string): void {
  ctx.db.run('INSERT INTO account_moderation (user_id, updated_at) VALUES (?, ?) ON CONFLICT (user_id) DO NOTHING', userId, ctx.now)
}

/** Updates one account's moderation state and returns the new row, or undefined when there is none. */
export function updateModeration(ctx: Ctx, userId: string, patch: ModerationPatch): ModerationRow | undefined {
  const old = getModeration(ctx, userId)
  if (!old) return undefined
  const next: ModerationRow = { ...old, ...patch, updated_at: ctx.now }
  ctx.db.run(
    `UPDATE account_moderation SET suspended_at = ?, suspended_by = ?, suspension_reason = ?, deleted_at = ?, updated_at = ?
     WHERE user_id = ?`,
    next.suspended_at, next.suspended_by, next.suspension_reason, next.deleted_at, next.updated_at, userId,
  )
  if (old.suspended_at === null && next.suspended_at !== null) {
    writeEventLog(ctx, {
      category: 'security', name: 'account_suspended', actorId: ctx.userId ?? next.suspended_by, subjectId: userId,
      targetType: 'user', targetId: userId, result: 'succeeded', metadata: { reason: next.suspension_reason },
    })
  } else if (old.suspended_at !== null && next.suspended_at === null) {
    writeEventLog(ctx, {
      category: 'security', name: 'account_unsuspended', actorId: ctx.userId, subjectId: userId,
      targetType: 'user', targetId: userId, result: 'succeeded', metadata: {},
    })
  }
  if (old.deleted_at === null && next.deleted_at !== null) {
    writeEventLog(ctx, {
      category: 'security', name: 'account_deletion_requested', actorId: ctx.userId ?? next.suspended_by, subjectId: userId,
      targetType: 'user', targetId: userId, result: 'succeeded', metadata: {},
    })
  }
  return next
}

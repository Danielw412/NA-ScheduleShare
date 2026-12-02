import type { Ctx } from '../core/context'
import { writeEventLog } from '../core/eventLog'
import { bool } from '../core/values'

/**
 * Write helpers for `schedule_share_links` (one public share link per
 * student). Ports the table's triggers: `schedule_share_links_set_updated_at`
 * (BEFORE UPDATE) and `schedule_share_links_capture_event` (AFTER INSERT OR
 * UPDATE, `private.capture_share_link_event`). Every write to the table must go
 * through these helpers.
 */

export interface ShareLinkRow {
  id: string
  owner_id: string
  token: string
  enabled: boolean
  created_at: string
  updated_at: string
}

interface StoredShareLinkRow {
  id: string
  owner_id: string
  token: string
  enabled: number
  created_at: string
  updated_at: string
}

export interface ShareLinkPatch {
  token?: string
  enabled?: boolean
}

function fromStored(row: StoredShareLinkRow): ShareLinkRow {
  return { ...row, enabled: bool(row.enabled) === true }
}

/**
 * A new share token. The original column default was `gen_random_uuid()`, so
 * tokens are random version-4 UUIDs stored in plain text. They are drawn from
 * `ctx.randomBytes` (the `gen_random_bytes` source), not from `ctx.newId()`,
 * so a token never depends on how row ids are generated.
 */
export function newShareToken(ctx: Ctx): string {
  const bytes = ctx.randomBytes(16)
  bytes[6] = (bytes[6] & 0x0f) | 0x40
  bytes[8] = (bytes[8] & 0x3f) | 0x80
  let hex = ''
  for (const byte of bytes) hex += byte.toString(16).padStart(2, '0')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

export function getShareLinkByOwner(ctx: Ctx, ownerId: string): ShareLinkRow | undefined {
  const row = ctx.db.get<StoredShareLinkRow>('SELECT * FROM schedule_share_links WHERE owner_id = ?', ownerId)
  return row ? fromStored(row) : undefined
}

/** Inserts a link for `ownerId` (enabled, with a fresh token) and logs `share_link_created`. */
export function insertShareLink(ctx: Ctx, ownerId: string): ShareLinkRow {
  const row: ShareLinkRow = {
    id: ctx.newId(),
    owner_id: ownerId,
    token: newShareToken(ctx),
    enabled: true,
    created_at: ctx.now,
    updated_at: ctx.now,
  }
  ctx.db.run(
    `INSERT INTO schedule_share_links (id, owner_id, token, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)`,
    row.id, row.owner_id, row.token, 1, row.created_at, row.updated_at,
  )
  captureShareLinkEvent(ctx, undefined, row)
  return row
}

/**
 * Updates one link and returns the new row (undefined when it does not
 * exist). Like the Postgres `set_updated_at` trigger, every update bumps
 * `updated_at`, even when no value changed.
 */
export function updateShareLink(ctx: Ctx, id: string, patch: ShareLinkPatch): ShareLinkRow | undefined {
  const stored = ctx.db.get<StoredShareLinkRow>('SELECT * FROM schedule_share_links WHERE id = ?', id)
  if (!stored) return undefined
  const old = fromStored(stored)
  const next: ShareLinkRow = {
    ...old,
    token: patch.token ?? old.token,
    enabled: patch.enabled ?? old.enabled,
    updated_at: ctx.now,
  }
  ctx.db.run(
    'UPDATE schedule_share_links SET token = ?, enabled = ?, updated_at = ? WHERE id = ?',
    next.token, next.enabled ? 1 : 0, next.updated_at, id,
  )
  captureShareLinkEvent(ctx, old, next)
  return next
}

/** `private.capture_share_link_event`: created / regenerated / revoked. */
function captureShareLinkEvent(ctx: Ctx, old: ShareLinkRow | undefined, next: ShareLinkRow): void {
  let name: string
  if (old === undefined) name = 'share_link_created'
  else if (old.token !== next.token) name = 'share_link_regenerated'
  else if (old.enabled && !next.enabled) name = 'share_link_revoked'
  else return
  writeEventLog(ctx, {
    category: 'audit', name, actorId: ctx.userId, subjectId: next.owner_id, targetType: 'schedule_share_link',
    targetId: next.id, result: 'succeeded', metadata: {},
  })
}

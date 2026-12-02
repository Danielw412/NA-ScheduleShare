import type { Ctx } from './context'
import { raise, SqlState } from './errors'
import { pgLower, trimSpaces } from './normalize'
import { toJson } from './values'

/**
 * The activity log (`event_logs`) and the administrator audit trail
 * (`audit_logs`). Never put names, emails, schedules, tokens, prompts, or
 * images into metadata; `safeEventMetadata` strips the keys known to carry
 * them, as the original did.
 */

export type EventCategory = 'security' | 'audit' | 'import' | 'admin'

const REDACTED_KEYS = new Set([
  'image', 'image_contents', 'uploaded_image', 'schedule_image', 'image_url',
  'image_metadata', 'file_metadata', 'permanent_url', 'signed_url', 'url',
  'prompt', 'complete_prompt', 'response', 'raw_response', 'complete_response',
  'share_token', 'token', 'password',
  // Not in the original list: secrets that exist only in this system (the password key, session tokens).
  'password_key', 'access_token', 'authorization', 'api_key', 'secret',
])

/** Personal data a browser has no reason to put into an event it reports. (Server-written audit snapshots do carry names.) */
const CLIENT_PERSONAL_KEYS = new Set(['email', 'full_name', 'name', 'first_name', 'last_name'])

/** Drops personal-data keys at every depth from metadata supplied by a browser. */
export function withoutClientPersonalData(input: unknown): unknown {
  if (Array.isArray(input)) return input.map((item) => withoutClientPersonalData(item))
  if (input === null || typeof input !== 'object') return input
  const kept: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(input as Record<string, unknown>)) {
    if (CLIENT_PERSONAL_KEYS.has(pgLower(key))) continue
    Object.defineProperty(kept, key, { value: withoutClientPersonalData(value), enumerable: true, writable: true, configurable: true })
  }
  return kept
}

/** `private.safe_event_metadata`: drops sensitive keys at every depth; NULL becomes `{}`. */
export function safeEventMetadata(input: unknown): unknown {
  if (input === null || input === undefined) return {}
  if (Array.isArray(input)) return input.map((item) => safeNested(item))
  if (typeof input === 'object') {
    const sanitized: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(input as Record<string, unknown>)) {
      if (REDACTED_KEYS.has(pgLower(key))) continue
      // defineProperty, so a key such as "__proto__" is stored as data like any other.
      Object.defineProperty(sanitized, key, { value: safeNested(value), enumerable: true, writable: true, configurable: true })
    }
    return sanitized
  }
  return input
}

/** Nested JSON null stays null (only a top-level NULL becomes an empty object). */
function safeNested(value: unknown): unknown {
  return value === null || value === undefined ? null : safeEventMetadata(value)
}

export interface EventLogInput {
  category: EventCategory
  /** `event_type`: lowercase snake case, 3 to 80 characters. */
  name: string
  actorId?: string | null
  subjectId?: string | null
  targetType?: string | null
  targetId?: string | null
  result?: string | null
  metadata?: unknown
}

/** `private.write_event_log`: appends one activity-log row and returns its id (null while logging is suppressed). */
export function writeEventLog(ctx: Ctx, event: EventLogInput): string | null {
  if (ctx.flags.suppressEventLogs) return null
  if (!['security', 'audit', 'import', 'admin'].includes(event.category)) {
    raise(SqlState.check, 'invalid_event_category')
  }
  if (!/^[a-z][a-z0-9_]{2,79}$/.test(event.name)) {
    raise(SqlState.check, 'new row violates check constraint', { details: 'event_logs_event_type_check' })
  }
  const actorId = event.actorId ?? null
  const subjectId = event.subjectId ?? null
  const actorName = actorId === null ? null : ctx.db.value<string>('SELECT full_name FROM profiles WHERE id = ?', actorId) ?? null
  const subjectName = subjectId === null ? null : ctx.db.value<string>('SELECT full_name FROM profiles WHERE id = ?', subjectId) ?? null
  const metadata = safeEventMetadata(event.metadata)
  if (metadata === null || typeof metadata !== 'object' || Array.isArray(metadata)) {
    raise(SqlState.check, 'new row violates check constraint', { details: 'event_logs_metadata_check' })
  }
  const id = ctx.newId()
  ctx.db.run(
    `INSERT INTO event_logs (id, log_category, event_type, actor_user_id, actor_name, subject_user_id, subject_name,
       target_type, target_id, result, metadata, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    id, event.category, event.name, actorId, actorName, subjectId, subjectName,
    event.targetType ?? null, event.targetId ?? null, event.result ?? null, JSON.stringify(metadata), ctx.now,
  )
  return id
}

export interface AuditInput {
  actorId: string | null
  action: string
  targetType: string
  targetId: string | null
  before: unknown
  after: unknown
  reason: string | null
}

/**
 * `private.write_audit`: records an administrator action. The original
 * `audit_logs_capture_event` trigger mirrored every audit row into the
 * activity log; that happens here.
 */
export function writeAudit(ctx: Ctx, audit: AuditInput): void {
  const reason = audit.reason === null ? null : trimSpaces(audit.reason) === '' ? null : trimSpaces(audit.reason)
  ctx.db.run(
    `INSERT INTO audit_logs (id, administrator_id, action_type, target_type, target_id, before_values, after_values, reason, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ctx.newId(), audit.actorId, audit.action, audit.targetType, audit.targetId, toJson(audit.before), toJson(audit.after), reason, ctx.now,
  )
  writeEventLog(ctx, {
    category: 'admin',
    name: audit.action,
    actorId: audit.actorId,
    targetType: audit.targetType,
    targetId: audit.targetId,
    result: 'succeeded',
    metadata: { before: audit.before ?? null, after: audit.after ?? null, reason },
  })
}

/** Runs `fn` with activity logging switched off (`set_config('app.suppress_event_logs', 'on', true)`), restoring the previous state. */
export function withSuppressedEventLogs<T>(ctx: Ctx, fn: () => T): T {
  const previous = ctx.flags.suppressEventLogs
  ctx.flags.suppressEventLogs = true
  try {
    return fn()
  } finally {
    ctx.flags.suppressEventLogs = previous
  }
}

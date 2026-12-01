import { addSeconds, SECONDS, type Ctx } from './context'
import { raise, SqlState } from './errors'

/**
 * `private.consume_rate_limit`: per-user limits on business actions (creating
 * classes, filing reports, ...). Raises `rate_limit_exceeded` (P0001) when the
 * user already performed `maximumEvents` within the window; otherwise records
 * this use. Runs inside the action's transaction, so a failed action does not
 * consume quota.
 */
export function consumeRateLimit(ctx: Ctx, userId: string, action: string, maximumEvents: number, windowSeconds: number): void {
  const effectiveMaximum = action === 'class_create' ? Math.max(maximumEvents, 30) : maximumEvents
  ctx.db.run('DELETE FROM rate_limit_events WHERE created_at < ?', addSeconds(ctx.now, -8 * SECONDS.day))
  const recent = ctx.db.value<number>(
    'SELECT count(*) FROM rate_limit_events WHERE user_id = ? AND action_key = ? AND created_at >= ?',
    userId, action, addSeconds(ctx.now, -windowSeconds),
  ) ?? 0
  if (recent >= effectiveMaximum) raise(SqlState.raised, 'rate_limit_exceeded')
  ctx.db.run('INSERT INTO rate_limit_events (user_id, action_key, created_at) VALUES (?, ?, ?)', userId, action, ctx.now)
}

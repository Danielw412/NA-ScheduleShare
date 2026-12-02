import { addSeconds, isoTimestamp, type Ctx } from '../../core/context'
import { raise, SqlState } from '../../core/errors'
import { isAdmin, requireActiveUser } from '../../core/guards'
import { pgLower, trimSpaces } from '../../core/normalize'
import { bool } from '../../core/values'
import { getScheduleImportModel, getScheduleImportSettings, thinkingLevels } from './settings'

/**
 * Admission to a screenshot import: who may run one, with which model, and
 * how often. Signed-in students are limited per account and guests per
 * hashed guest key, both in fixed windows from the settings row.
 */

/** `to_timestamp(floor(extract(epoch from clock_timestamp()) / window_seconds) * window_seconds)`. */
function currentWindowStart(clock: string, windowSeconds: number): string {
  const epochSeconds = Date.parse(clock) / 1000
  return isoTimestamp(new Date(Math.floor(epochSeconds / windowSeconds) * windowSeconds * 1000))
}

interface WindowCounter {
  table: 'schedule_import_rate_limits' | 'schedule_import_guest_rate_limits'
  keyColumn: 'user_id' | 'guest_key'
  key: string
}

/**
 * One use of a fixed-window counter: expired windows are purged, then the
 * current window's count is created or incremented while it is below
 * `maximumRequests`. Raises `rate_limit_exceeded` (P0001) when it is not.
 */
function consumeWindow(ctx: Ctx, counter: WindowCounter, maximumRequests: number, windowSeconds: number): void {
  const windowStart = currentWindowStart(ctx.clock(), windowSeconds)
  ctx.db.run(`DELETE FROM ${counter.table} WHERE expires_at < ?`, ctx.clock())
  const consumed = ctx.db.value<number>(
    `INSERT INTO ${counter.table} (${counter.keyColumn}, window_started_at, request_count, expires_at) VALUES (?, ?, 1, ?)
     ON CONFLICT (${counter.keyColumn}, window_started_at) DO UPDATE SET request_count = request_count + 1
       WHERE ${counter.table}.request_count < ?
     RETURNING request_count`,
    counter.key, windowStart, addSeconds(windowStart, windowSeconds + 60), maximumRequests,
  )
  if (consumed === undefined) raise(SqlState.raised, 'rate_limit_exceeded')
}

/** `private.consume_schedule_import_rate_limit(actor_id)`: one import for a signed-in student. */
export function consumeScheduleImportRateLimit(ctx: Ctx, actorId: string): void {
  const settings = getScheduleImportSettings(ctx)
  if (!settings) raise(SqlState.prerequisite, 'schedule_import_not_configured')
  consumeWindow(ctx, { table: 'schedule_import_rate_limits', keyColumn: 'user_id', key: actorId }, settings.rate_limit_max, settings.rate_limit_window_seconds)
}

export interface ImportPreparation {
  user_id: string
  is_admin: boolean
  bypassed_rate_limit: boolean | null
  model_id: string | null
  thinking_level: string | null
  output_token_limit: number | null
}

/**
 * `private.schedule_import_prepare(developer_mode, requested_model_id, requested_thinking_level)`:
 * admits a signed-in student's import. Developer mode (administrators only)
 * may override the model and thinking level and skips the rate limit; anyone
 * else may not override and consumes one import. The chosen model must be
 * enabled and compatible.
 */
export function scheduleImportPrepare(ctx: Ctx, developerMode: boolean | null, requestedModelId: string | null, requestedThinkingLevel: string | null): ImportPreparation[] {
  const actorId = requireActiveUser(ctx)
  const actorIsAdmin = isAdmin(ctx, actorId)
  const settings = getScheduleImportSettings(ctx)
  let modelId = settings?.active_model_id ?? null
  let thinkingLevel = settings?.thinking_level ?? null
  const outputTokenLimit = settings?.output_token_limit ?? null

  if (developerMode === true) {
    if (!actorIsAdmin) raise(SqlState.forbidden, 'developer_mode_administrator_required')
    const overrideModel = requestedModelId === null ? '' : trimSpaces(requestedModelId)
    const overrideLevel = requestedThinkingLevel === null ? '' : pgLower(trimSpaces(requestedThinkingLevel))
    if (overrideModel !== '') modelId = overrideModel
    if (overrideLevel !== '') thinkingLevel = overrideLevel
  } else if (requestedModelId !== null || requestedThinkingLevel !== null) {
    raise(SqlState.forbidden, 'developer_overrides_not_allowed')
  } else {
    consumeScheduleImportRateLimit(ctx, actorId)
  }

  const model = getScheduleImportModel(ctx, modelId)
  if (!model || bool(model.enabled) !== true) raise(SqlState.check, 'schedule_import_model_not_enabled')
  if (bool(model.supports_image_input) !== true || bool(model.supports_structured_output) !== true) raise(SqlState.check, 'schedule_import_model_incompatible')
  // `if not level = any(levels)` and `if limit > max`: NULL never raises.
  if (thinkingLevel !== null && !thinkingLevels(model).includes(thinkingLevel)) raise(SqlState.check, 'schedule_import_thinking_level_unsupported')
  if (outputTokenLimit !== null && outputTokenLimit > model.max_output_tokens) raise(SqlState.check, 'schedule_import_output_limit_unsupported')

  return [{
    user_id: actorId,
    is_admin: actorIsAdmin,
    bypassed_rate_limit: developerMode,
    model_id: modelId,
    thinking_level: thinkingLevel,
    output_token_limit: outputTokenLimit,
  }]
}

/**
 * `private.schedule_import_prepare_guest(input_guest_key)`: admits a guest's
 * import, keyed by the Worker's 64-hex-digit hash of the visitor, under the
 * same window limit, and returns the production model configuration.
 */
export function scheduleImportPrepareGuest(ctx: Ctx, guestKey: string | null): { model_id: string; thinking_level: string; output_token_limit: number }[] {
  if (guestKey === null || !/^[0-9a-f]{64}$/.test(guestKey)) raise(SqlState.check, 'invalid_guest_import_key')
  const settings = getScheduleImportSettings(ctx)
  if (!settings) raise(SqlState.prerequisite, 'schedule_import_not_configured')
  const model = getScheduleImportModel(ctx, settings.active_model_id)
  const usable = model !== undefined && bool(model.enabled) === true && bool(model.supports_image_input) === true
    && bool(model.supports_structured_output) === true && thinkingLevels(model).includes(settings.thinking_level)
    && settings.output_token_limit <= model.max_output_tokens
  if (!usable) raise(SqlState.check, 'schedule_import_model_not_enabled')
  consumeWindow(ctx, { table: 'schedule_import_guest_rate_limits', keyColumn: 'guest_key', key: guestKey }, settings.rate_limit_max, settings.rate_limit_window_seconds)
  return [{ model_id: settings.active_model_id, thinking_level: settings.thinking_level, output_token_limit: settings.output_token_limit }]
}

/**
 * `private.schedule_import_guest_match_count(input_class_ids)`: how many
 * active, onboarded students are enrolled in any of the sections a guest's
 * screenshot matched (shown as social proof; no identities).
 */
export function scheduleImportGuestMatchCount(ctx: Ctx, classIds: (string | null)[] | null): number {
  const ids = (classIds ?? []).filter((id): id is string => id !== null)
  return ctx.db.value<number>(
    `SELECT count(DISTINCT enrollment.student_id)
     FROM class_enrollments enrollment
     JOIN profiles profile ON profile.id = enrollment.student_id
     LEFT JOIN account_moderation moderation ON moderation.user_id = profile.id
     WHERE enrollment.active = 1
       AND enrollment.class_id IN (SELECT value FROM json_each(?))
       AND profile.onboarding_completed = 1
       AND moderation.suspended_at IS NULL
       AND moderation.deleted_at IS NULL`,
    JSON.stringify(ids),
  ) ?? 0
}

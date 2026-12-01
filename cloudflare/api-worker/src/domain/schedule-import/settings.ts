import type { Ctx } from '../../core/context'
import { raise, SqlState } from '../../core/errors'
import { writeAudit } from '../../core/eventLog'
import { requireAdmin } from '../../core/guards'
import { pgLower, trimSpaces } from '../../core/normalize'
import { bool, fromJsonArray, toInt } from '../../core/values'

/**
 * The screenshot importer's configuration: the one-row
 * `schedule_import_settings` table (model, thinking level, output limit, rate
 * limit, diagnostic retention, progress bar, retry switch) and the catalogue
 * of Gemini models an administrator may choose from.
 */

export interface ScheduleImportSettingsRow {
  singleton: number
  active_model_id: string
  thinking_level: string
  output_token_limit: number
  rate_limit_max: number
  rate_limit_window_seconds: number
  diagnostic_retention_seconds: number
  updated_by: string | null
  updated_at: string
  progress_bar_duration_ms: number
  retry_incomplete_results: number
}

export interface ScheduleImportModelRow {
  model_id: string
  display_name: string
  enabled: number
  supports_image_input: number
  supports_structured_output: number
  /** JSON array text. */
  supported_thinking_levels: string
  max_output_tokens: number
  created_at: string
  updated_at: string
}

export function getScheduleImportSettings(ctx: Ctx): ScheduleImportSettingsRow | undefined {
  return ctx.db.get<ScheduleImportSettingsRow>('SELECT * FROM schedule_import_settings WHERE singleton = 1')
}

export function getScheduleImportModel(ctx: Ctx, modelId: string | null): ScheduleImportModelRow | undefined {
  if (modelId === null) return undefined
  return ctx.db.get<ScheduleImportModelRow>('SELECT * FROM schedule_import_models WHERE model_id = ?', modelId)
}

/** `supported_thinking_levels` of a model as an array. */
export function thinkingLevels(model: ScheduleImportModelRow): string[] {
  return fromJsonArray<string>(model.supported_thinking_levels)
}

/** `to_jsonb(settings)` of the settings row, as the audit trail stored it; NULL when there is no row. */
function settingsJson(row: ScheduleImportSettingsRow | undefined): Record<string, unknown> | null {
  if (!row) return null
  return {
    singleton: true,
    active_model_id: row.active_model_id,
    thinking_level: row.thinking_level,
    output_token_limit: row.output_token_limit,
    rate_limit_max: row.rate_limit_max,
    rate_limit_window_seconds: row.rate_limit_window_seconds,
    diagnostic_retention_seconds: row.diagnostic_retention_seconds,
    updated_by: row.updated_by,
    updated_at: row.updated_at,
    progress_bar_duration_ms: row.progress_bar_duration_ms,
    retry_incomplete_results: bool(row.retry_incomplete_results),
  }
}

function notNullViolation(column: string): never {
  raise(SqlState.notNull, `null value in column "${column}" of relation "schedule_import_settings" violates not-null constraint`)
}

/** `public.get_schedule_import_ui_settings()`: the progress-bar length and retry switch the import dialog uses, zero or one row. */
export function getScheduleImportUiSettings(ctx: Ctx): { progress_bar_duration_ms: number; retry_incomplete_results: boolean }[] {
  const row = getScheduleImportSettings(ctx)
  if (!row) return []
  return [{ progress_bar_duration_ms: row.progress_bar_duration_ms, retry_incomplete_results: bool(row.retry_incomplete_results) === true }]
}

export interface ScheduleImportModelListing {
  model_id: string
  display_name: string
  enabled: boolean
  supports_image_input: boolean
  supports_structured_output: boolean
  supported_thinking_levels: string[]
  max_output_tokens: number
  is_active: boolean
  production_thinking_level: string
  production_output_token_limit: number
}

/** `private.admin_list_schedule_import_models()`: every model with the production configuration, by display name. */
export function adminListScheduleImportModels(ctx: Ctx): ScheduleImportModelListing[] {
  requireAdmin(ctx)
  const settings = getScheduleImportSettings(ctx)
  if (!settings) return []
  return ctx.db.all<ScheduleImportModelRow>('SELECT * FROM schedule_import_models ORDER BY display_name').map((model) => ({
    model_id: model.model_id,
    display_name: model.display_name,
    enabled: bool(model.enabled) === true,
    supports_image_input: bool(model.supports_image_input) === true,
    supports_structured_output: bool(model.supports_structured_output) === true,
    supported_thinking_levels: thinkingLevels(model),
    max_output_tokens: model.max_output_tokens,
    is_active: model.model_id === settings.active_model_id,
    production_thinking_level: settings.thinking_level,
    production_output_token_limit: settings.output_token_limit,
  }))
}

/** Updates the settings row (stamping `updated_at`, as `set_updated_at` did) and audits the change. */
function updateSettingsAudited(
  ctx: Ctx,
  actorId: string,
  assignments: Record<string, string | number | null>,
  audit: { action: string; targetId: string },
): void {
  const before = settingsJson(getScheduleImportSettings(ctx))
  const columns = Object.keys(assignments)
  ctx.db.run(
    `UPDATE schedule_import_settings SET ${columns.map((column) => `${column} = ?`).join(', ')}, updated_by = ?, updated_at = ? WHERE singleton = 1`,
    ...columns.map((column) => assignments[column]), actorId, ctx.now,
  )
  const after = settingsJson(getScheduleImportSettings(ctx))
  writeAudit(ctx, {
    actorId, action: audit.action, targetType: 'ai_model_config', targetId: audit.targetId,
    before, after, reason: 'Updated from the administrator AI settings panel',
  })
}

/**
 * `private.admin_update_schedule_import_settings(next_model_id, next_thinking_level, next_output_token_limit)`:
 * selects the production model, thinking level and output limit. The model
 * must be enabled, accept images and structured output, and support the
 * level; the limit must be 256 to 8192 and within the model's maximum.
 */
export function adminUpdateScheduleImportSettings(ctx: Ctx, nextModelId: string | null, nextThinkingLevel: string | null, nextOutputTokenLimit: number | null): void {
  const actorId = requireAdmin(ctx)
  const model = getScheduleImportModel(ctx, nextModelId === null ? null : trimSpaces(nextModelId))
  if (!model || bool(model.enabled) !== true) raise(SqlState.check, 'schedule_import_model_not_enabled')
  if (bool(model.supports_image_input) !== true || bool(model.supports_structured_output) !== true) raise(SqlState.check, 'schedule_import_model_incompatible')
  const level = nextThinkingLevel === null ? null : pgLower(trimSpaces(nextThinkingLevel))
  // `if not level = any(levels)`: a NULL level is not rejected here; the update then fails on NOT NULL.
  if (level !== null && !thinkingLevels(model).includes(level)) raise(SqlState.check, 'schedule_import_thinking_level_unsupported')
  if (nextOutputTokenLimit !== null && (nextOutputTokenLimit < 256 || nextOutputTokenLimit > 8192 || nextOutputTokenLimit > model.max_output_tokens)) {
    raise(SqlState.check, 'schedule_import_output_limit_unsupported')
  }
  if (level === null) notNullViolation('thinking_level')
  if (nextOutputTokenLimit === null) notNullViolation('output_token_limit')
  updateSettingsAudited(
    ctx, actorId,
    { active_model_id: model.model_id, thinking_level: level, output_token_limit: nextOutputTokenLimit },
    { action: 'schedule_import_model_configuration_changed', targetId: model.model_id },
  )
}

/** `private.admin_update_schedule_import_progress_duration(next_progress_bar_duration_ms)`: 1 to 30 seconds. */
export function adminUpdateScheduleImportProgressDuration(ctx: Ctx, nextDurationMs: number | null): void {
  const actorId = requireAdmin(ctx)
  if (nextDurationMs !== null && (nextDurationMs < 1000 || nextDurationMs > 30000)) raise(SqlState.check, 'schedule_import_progress_duration_invalid')
  if (nextDurationMs === null) notNullViolation('progress_bar_duration_ms')
  updateSettingsAudited(
    ctx, actorId,
    { progress_bar_duration_ms: nextDurationMs },
    { action: 'schedule_import_ui_configuration_changed', targetId: 'progress_bar_duration' },
  )
}

/** `private.admin_update_schedule_import_retry_setting(next_retry_incomplete_results)`: whether incomplete readings are retried. */
export function adminUpdateScheduleImportRetrySetting(ctx: Ctx, nextRetry: boolean | null): void {
  const actorId = requireAdmin(ctx)
  if (nextRetry === null) notNullViolation('retry_incomplete_results')
  updateSettingsAudited(
    ctx, actorId,
    { retry_incomplete_results: toInt(nextRetry) },
    { action: 'schedule_import_retry_configuration_changed', targetId: 'retry_incomplete_results' },
  )
}

import { addSeconds, type Ctx } from '../../core/context'
import { raise, SqlState } from '../../core/errors'
import { writeAudit } from '../../core/eventLog'
import { requireAdmin } from '../../core/guards'
import { charLength, PG_SPACE_CLASS } from '../../core/normalize'
import { bool, fromJson, toJson } from '../../core/values'
import { jsonbOutput, jsonbTypeof } from '../schedule-engine/jsonb'
import { getScheduleImportSettings, thinkingLevels, type ScheduleImportModelRow } from './settings'

/**
 * Temporary diagnostic logs an administrator records while testing the
 * importer in developer mode: the exact prompt, the raw model output and the
 * validation result, kept for the configured retention period.
 */

const DIAGNOSTIC_STATUSES = ['success', 'validation_error', 'provider_error']

/**
 * `sensitive_text ~* '(authorization\s*:|bearer\s+[a-z0-9._-]+|x-goog-api-key|data:image/|"(data|base64|image_bytes|authorization|token|secret|api_key)"\s*:)'`.
 * Without the `u` flag, case-insensitive matching never maps a non-ASCII
 * character onto an ASCII letter, as in Postgres.
 */
const SENSITIVE_PAYLOAD = new RegExp(
  `(authorization[${PG_SPACE_CLASS}]*:|bearer[${PG_SPACE_CLASS}]+[a-z0-9._-]+|x-goog-api-key|data:image/|"(data|base64|image_bytes|authorization|token|secret|api_key)"[${PG_SPACE_CLASS}]*:)`,
  'i',
)

/** `concat_ws(' ', ...)`: NULL arguments are skipped. */
function concatWithSpaces(parts: (string | null)[]): string {
  return parts.filter((part): part is string => part !== null).join(' ')
}

/** `jsonb::text`, or NULL for SQL NULL. */
function jsonbTextOrNull(value: unknown): string | null {
  return value === null || value === undefined ? null : jsonbOutput(value)
}

/** Whether the model can be used for a diagnostic with this level and limit (the original's `exists (...)` check). */
function diagnosticModelAllowed(model: ScheduleImportModelRow | undefined, level: string | null, limit: number | null): boolean {
  if (!model || bool(model.enabled) !== true || level === null || limit === null) return false
  return thinkingLevels(model).includes(level) && limit >= 256 && limit <= Math.min(8192, model.max_output_tokens)
}

export interface DiagnosticInput {
  status: string | null
  modelId: string | null
  thinkingLevel: string | null
  outputTokenLimit: number | null
  prompt: string | null
  rawOutput: string | null
  parsedOutput: unknown
  validationErrors: unknown
  providerError: unknown
  timingMs: number | null
  imageMetadata: unknown
}

/**
 * `private.record_schedule_import_diagnostic(...)`: stores one diagnostic for
 * the calling administrator and returns its id. The model configuration must
 * be valid, sizes are bounded, and a payload that looks like it carries a
 * credential or image bytes is refused. Expired diagnostics are purged first.
 */
export function recordScheduleImportDiagnostic(ctx: Ctx, input: DiagnosticInput): string {
  const actorId = requireAdmin(ctx)
  // `status not in (...)` is not true for NULL; a NULL status then fails NOT NULL on insert.
  if (input.status !== null && !DIAGNOSTIC_STATUSES.includes(input.status)) raise(SqlState.check, 'invalid_diagnostic_status')
  const model = input.modelId === null ? undefined
    : ctx.db.get<ScheduleImportModelRow>('SELECT * FROM schedule_import_models WHERE model_id = ?', input.modelId)
  if (!diagnosticModelAllowed(model, input.thinkingLevel, input.outputTokenLimit)) raise(SqlState.check, 'invalid_diagnostic_model_configuration')

  const validationErrors = input.validationErrors ?? []
  // `jsonb_typeof(NULL) <> 'array'` is NULL, so a NULL image list passes here and fails NOT NULL on insert.
  if (jsonbTypeof(validationErrors) !== 'array' || (input.imageMetadata !== null && jsonbTypeof(input.imageMetadata) !== 'array')) {
    raise(SqlState.check, 'invalid_diagnostic_metadata')
  }
  if ((input.prompt !== null && charLength(input.prompt) > 20000)
    || charLength(input.rawOutput ?? '') > 200000
    || (input.timingMs !== null && input.timingMs < 0)) {
    raise(SqlState.check, 'diagnostic_payload_too_large')
  }

  const sensitiveText = concatWithSpaces([
    input.prompt,
    input.rawOutput,
    jsonbTextOrNull(input.parsedOutput) ?? '',
    jsonbTextOrNull(input.validationErrors) ?? '',
    jsonbTextOrNull(input.providerError) ?? '',
    jsonbTextOrNull(input.imageMetadata),
  ])
  if (SENSITIVE_PAYLOAD.test(sensitiveText)) raise(SqlState.check, 'sensitive_diagnostic_payload_rejected')

  const retentionSeconds = getScheduleImportSettings(ctx)?.diagnostic_retention_seconds ?? null
  ctx.db.run('DELETE FROM schedule_import_diagnostic_logs WHERE expires_at <= ?', ctx.clock())

  const id = ctx.newId()
  ctx.db.run(
    `INSERT INTO schedule_import_diagnostic_logs (id, administrator_id, status, model_id, thinking_level, output_token_limit, prompt,
       raw_output, parsed_output, validation_errors, provider_error, timing_ms, image_metadata, created_at, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    id, actorId, input.status, input.modelId, input.thinkingLevel, input.outputTokenLimit, input.prompt,
    input.rawOutput, toJson(input.parsedOutput), JSON.stringify(validationErrors), toJson(input.providerError), input.timingMs,
    toJson(input.imageMetadata), ctx.now, retentionSeconds === null ? null : addSeconds(ctx.clock(), retentionSeconds),
  )
  return id
}

interface DiagnosticRow {
  id: string
  status: string
  model_id: string
  thinking_level: string
  output_token_limit: number
  prompt: string
  raw_output: string | null
  parsed_output: string | null
  validation_errors: string
  provider_error: string | null
  timing_ms: number
  image_metadata: string
  created_at: string
  expires_at: string
}

/**
 * `private.admin_list_schedule_import_diagnostics()`: purges expired
 * diagnostics, audits the access, and returns the newest 100.
 */
export function adminListScheduleImportDiagnostics(ctx: Ctx): Record<string, unknown>[] {
  const actorId = requireAdmin(ctx)
  ctx.db.run('DELETE FROM schedule_import_diagnostic_logs WHERE expires_at <= ?', ctx.clock())
  const visibleCount = ctx.db.value<number>('SELECT count(*) FROM schedule_import_diagnostic_logs') ?? 0
  writeAudit(ctx, {
    actorId, action: 'schedule_import_diagnostic_logs_accessed', targetType: 'ai_diagnostic_log', targetId: null,
    before: null, after: { log_count: visibleCount }, reason: 'Viewed temporary AI diagnostic logs',
  })
  return ctx.db.all<DiagnosticRow>('SELECT * FROM schedule_import_diagnostic_logs ORDER BY created_at DESC LIMIT 100').map((row) => ({
    diagnostic_id: row.id,
    status: row.status,
    model_id: row.model_id,
    thinking_level: row.thinking_level,
    output_token_limit: row.output_token_limit,
    prompt: row.prompt,
    raw_output: row.raw_output,
    parsed_output: fromJson(row.parsed_output),
    validation_errors: fromJson(row.validation_errors),
    provider_error: fromJson(row.provider_error),
    timing_ms: row.timing_ms,
    image_metadata: fromJson(row.image_metadata),
    created_at: row.created_at,
    expires_at: row.expires_at,
  }))
}

/** `private.admin_delete_schedule_import_diagnostic(target_diagnostic_id)`: deletes one diagnostic and audits it. */
export function adminDeleteScheduleImportDiagnostic(ctx: Ctx, diagnosticId: string | null): void {
  const actorId = requireAdmin(ctx)
  const row = diagnosticId === null ? undefined
    : ctx.db.get<Pick<DiagnosticRow, 'id' | 'status' | 'model_id' | 'created_at' | 'expires_at'>>(
      'SELECT id, status, model_id, created_at, expires_at FROM schedule_import_diagnostic_logs WHERE id = ?',
      diagnosticId,
    )
  if (!row) raise(SqlState.notFound, 'schedule_import_diagnostic_not_found')
  ctx.db.run('DELETE FROM schedule_import_diagnostic_logs WHERE id = ?', row.id)
  writeAudit(ctx, {
    actorId, action: 'schedule_import_diagnostic_log_deleted', targetType: 'ai_diagnostic_log', targetId: row.id,
    before: { diagnostic_id: row.id, status: row.status, model_id: row.model_id, created_at: row.created_at, expires_at: row.expires_at },
    after: null, reason: 'Deleted from the administrator AI settings panel',
  })
}

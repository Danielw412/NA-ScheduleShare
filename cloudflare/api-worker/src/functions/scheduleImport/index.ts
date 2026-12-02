import type { Envelope } from '../../backend'
import { allowedOrigins, backend, type AppEnv } from '../../env'
import { boundedBody, clientIp, RequestError } from '../../http/respond'
import { errorFields, type FunctionLogger } from '../../observability'
import {
  handleScheduleImportRequest,
  HttpError,
  type CourseRecord,
  type DiagnosticPayload,
  type ExistingClassRecord,
  type ImportConfiguration,
  type MeetingSlot,
  type ScheduleImportDependencies,
} from './core'
import { defaultUnknownSingleDayTerms } from './single-day-term'

/**
 * Wires the screenshot importer (`./core.ts`) to this backend. It is the
 * former Supabase Edge Function's `index.ts`: every Supabase call became a
 * call to the database object.
 *
 *   signed-in student   `schedule_import_prepare` etc. run as that user
 *   signed-out visitor  the guest functions, keyed by a hash of address and
 *                       browser (never stored in the clear)
 *
 * The catalogue and class lists are read with server-only functions, and only
 * after the caller's import was authorised and counted against its limit.
 * Screenshots are never logged or stored; the audit event records sizes,
 * outcomes and what the model read.
 */

export const SCHEDULE_IMPORT_FUNCTION = 'schedule-import'

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
/** Three screenshots of at most 10 MB each, plus form overhead. */
const MAX_UPLOAD_BYTES = 31 * 1024 * 1024

/** A failed database call. The message is the function's own error text, which the importer maps to its responses. */
class BackendCallError extends Error {
  constructor(readonly rpc: string, readonly code: string, message: string) {
    super(message)
    this.name = 'BackendCallError'
  }
}

function unwrap(rpc: string, result: Envelope<unknown>): unknown {
  if (!result.ok) throw new BackendCallError(rpc, result.error.code, result.error.message)
  return result.value
}

async function callInternal(env: AppEnv, name: string, args: Record<string, unknown>): Promise<unknown> {
  return unwrap(name, await backend(env, 'callInternal', name, args))
}

async function callAsUser(env: AppEnv, userId: string, name: string, args: Record<string, unknown>): Promise<unknown> {
  return unwrap(name, await backend(env, 'callAsUser', userId, name, args))
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function firstRow(value: unknown): Record<string, unknown> | undefined {
  const row = Array.isArray(value) ? value[0] : value
  return isRecord(row) ? row : undefined
}

// ---------------------------------------------------------------- audit context

interface ProviderAttemptAudit {
  attempt: number
  http_status: number | null
  raw_output_excerpt: string | null
  parsed_output: unknown
  parse_error: string | null
  provider_error: unknown
}

interface ImportAuditContext {
  import_id: string | null
  user_id: string | null
  is_guest: boolean | null
  developer_mode: boolean
  image_metadata: Array<{ index: number; mime_type: string; byte_size: number }>
  configuration: {
    model_id: string
    thinking_level: string
    output_token_limit: number
    retry_incomplete_results: boolean
  } | null
  catalog_count: number | null
  course_ids_considered: string[]
  existing_class_count: number | null
  provider_attempts: ProviderAttemptAudit[]
}

function createAuditContext(): ImportAuditContext {
  return {
    import_id: null,
    user_id: null,
    is_guest: null,
    developer_mode: false,
    image_metadata: [],
    configuration: null,
    catalog_count: null,
    course_ids_considered: [],
    existing_class_count: null,
    provider_attempts: [],
  }
}

/** Best effort: the importer itself returns the specific error for a malformed upload. */
function captureUploadMetadata(formData: FormData | null, context: ImportAuditContext): void {
  if (!formData) return
  const importId = formData.get('import_id')
  context.import_id = typeof importId === 'string' && UUID_PATTERN.test(importId) ? importId : null
  context.developer_mode = formData.get('developer_mode') === 'true'
  context.image_metadata = formData.getAll('images')
    .filter((value): value is File => value instanceof File)
    .map((file, index) => ({ index: index + 1, mime_type: file.type || 'unknown', byte_size: file.size }))
}

// ---------------------------------------------------------------- Gemini transport with audit capture

function geminiResponseText(value: unknown): string | null {
  if (!isRecord(value) || !Array.isArray(value.candidates) || value.candidates.length === 0) return null
  const candidate = value.candidates[0]
  if (!isRecord(candidate) || !isRecord(candidate.content) || !Array.isArray(candidate.content.parts)) return null
  const parts = candidate.content.parts
    .filter(isRecord)
    .map((part) => typeof part.text === 'string' ? part.text : '')
    .filter(Boolean)
  return parts.length > 0 ? parts.join('') : null
}

function truncateAuditText(value: string | null, limit = 12_000): string | null {
  if (!value) return null
  return value.length > limit ? `${value.slice(0, limit)}…` : value
}

function parseAuditOutput(rawOutput: string | null): { parsed: unknown; error: string | null } {
  if (!rawOutput) return { parsed: null, error: null }
  try {
    return { parsed: JSON.parse(rawOutput), error: null }
  } catch (caught) {
    return { parsed: null, error: caught instanceof Error ? caught.message.slice(0, 500) : 'The provider output was not valid JSON.' }
  }
}

function providerErrorSummary(value: unknown): unknown {
  if (!isRecord(value)) return null
  const error = isRecord(value.error) ? value.error : value
  const summary: Record<string, unknown> = {}
  for (const key of ['code', 'status', 'message']) {
    const item = error[key]
    if (typeof item === 'string' || typeof item === 'number') summary[key] = item
  }
  return Object.keys(summary).length > 0 ? summary : null
}

/**
 * Calls Gemini, records each attempt for the audit event, and gives classes
 * that meet on one day type with an unreadable term the full-year default
 * (`defaultUnknownSingleDayTerms`) before the importer validates the output.
 */
function fetchGeminiWithTermDefaults(context: ImportAuditContext, fetcher: typeof fetch): typeof fetch {
  return async (input, init) => {
    let response: Response
    try {
      response = await fetcher(input, init)
    } catch (caught) {
      context.provider_attempts.push({
        attempt: context.provider_attempts.length + 1,
        http_status: null,
        raw_output_excerpt: null,
        parsed_output: null,
        parse_error: null,
        provider_error: { category: 'network', message: caught instanceof Error ? caught.message.slice(0, 1000) : String(caught).slice(0, 1000) },
      })
      throw caught
    }

    const payload = await response.clone().json().catch(() => null) as unknown
    if (!response.ok) {
      context.provider_attempts.push({
        attempt: context.provider_attempts.length + 1,
        http_status: response.status,
        raw_output_excerpt: null,
        parsed_output: null,
        parse_error: null,
        provider_error: providerErrorSummary(payload),
      })
      return response
    }

    let changed = false
    if (isRecord(payload) && Array.isArray(payload.candidates)) {
      for (const candidate of payload.candidates) {
        if (!isRecord(candidate) || !isRecord(candidate.content) || !Array.isArray(candidate.content.parts)) continue
        for (const part of candidate.content.parts) {
          if (!isRecord(part) || typeof part.text !== 'string') continue
          const rewritten = defaultUnknownSingleDayTerms(part.text)
          if (rewritten === part.text) continue
          part.text = rewritten
          changed = true
        }
      }
    }

    const rawOutput = geminiResponseText(payload)
    const parsed = parseAuditOutput(rawOutput)
    context.provider_attempts.push({
      attempt: context.provider_attempts.length + 1,
      http_status: response.status,
      raw_output_excerpt: truncateAuditText(rawOutput),
      parsed_output: parsed.parsed,
      parse_error: parsed.error,
      provider_error: null,
    })

    if (!changed) return response
    const headers = new Headers(response.headers)
    headers.delete('content-length')
    headers.delete('content-encoding')
    return new Response(JSON.stringify(payload), { status: response.status, statusText: response.statusText, headers })
  }
}

// ---------------------------------------------------------------- database access

/** A signed-out visitor is limited by a hash of the connecting address and browser; neither is stored. */
async function guestKeyForRequest(request: Request): Promise<string> {
  const userAgent = request.headers.get('user-agent')?.slice(0, 300) ?? 'unknown'
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`${clientIp(request)}|${userAgent}`))
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('')
}

async function resolveRequester(env: AppEnv, token: string, request: Request): Promise<{ userId: string | null; guestKey: string | null }> {
  if (token === '') return { userId: null, guestKey: await guestKeyForRequest(request) }
  // Null for an unknown, ended or password-reset-only session; the importer answers 401.
  const access = await backend(env, 'access', token)
  if (!access) throw new Error('Authenticated user missing.')
  // Refused before the upload is read; the outer Worker already checked this, the media object checks again.
  if (!access.active) throw new HttpError(403, 'account_inactive', 'Your account is not active, so schedule importing is unavailable.')
  return { userId: access.userId, guestKey: null }
}

async function prepareImport(
  env: AppEnv,
  input: { developerMode: boolean; modelId: string | null; thinkingLevel: string | null },
  requester: { userId: string | null; guestKey: string | null },
): Promise<ImportConfiguration> {
  const userId = requester.userId
  const [prepared, profile, uiSettings] = userId
    ? await Promise.all([
        callAsUser(env, userId, 'schedule_import_prepare', {
          p_developer_mode: input.developerMode,
          p_model_id: input.modelId,
          p_thinking_level: input.thinkingLevel,
        }),
        callAsUser(env, userId, 'get_my_profile', {}),
        callAsUser(env, userId, 'get_schedule_import_ui_settings', {}),
      ])
    : await Promise.all([
        callInternal(env, 'schedule_import_prepare_guest', { p_guest_key: requester.guestKey }),
        Promise.resolve(null),
        // Open to signed-out visitors, so it is called as one.
        backend(env, 'callRpc', { token: null, service: false, name: 'get_schedule_import_ui_settings', args: {} })
          .then((result) => unwrap('get_schedule_import_ui_settings', result)),
      ])
  const value = firstRow(prepared)
  if (!value) throw new Error('Schedule import configuration is missing.')
  const grade = isRecord(profile) ? Number(profile.grade) : Number.NaN
  const uiRow = firstRow(uiSettings)
  return {
    user_id: userId,
    grade: userId && [9, 10, 11, 12].includes(grade) ? grade as ImportConfiguration['grade'] : null,
    is_guest: userId === null,
    is_admin: Boolean(value.is_admin),
    bypassed_rate_limit: Boolean(value.bypassed_rate_limit),
    model_id: String(value.model_id ?? ''),
    thinking_level: String(value.thinking_level ?? '') as ImportConfiguration['thinking_level'],
    output_token_limit: Number(value.output_token_limit),
    retry_incomplete_results: uiRow?.retry_incomplete_results === undefined ? true : Boolean(uiRow.retry_incomplete_results),
  }
}

async function loadCatalog(env: AppEnv): Promise<CourseRecord[]> {
  const rows = await callInternal(env, 'schedule_import_catalog', {})
  if (!Array.isArray(rows)) throw new Error('Course catalogue is unavailable.')
  if (rows.length > 20_000) throw new Error('Course catalogue exceeds the safe import limit.')
  return rows.filter(isRecord).map((row) => ({
    id: String(row.id ?? ''),
    name: String(row.name ?? ''),
    term_policy: row.term_policy as CourseRecord['term_policy'],
    aliases: Array.isArray(row.aliases)
      ? row.aliases.flatMap((alias) => {
          const trimmed = typeof alias === 'string' ? alias.trim() : ''
          return trimmed ? [trimmed] : []
        })
      : [],
  }))
}

async function loadClasses(env: AppEnv, courseIds: string[]): Promise<ExistingClassRecord[]> {
  const selectedCourseIds = [...new Set(courseIds)]
  if (selectedCourseIds.length === 0) return []
  const rows = await callInternal(env, 'schedule_import_classes', { p_course_name_ids: selectedCourseIds })
  if (!Array.isArray(rows)) throw new Error('Class list is unavailable.')
  if (rows.length > 20_000) throw new Error('Class list exceeds the safe import limit.')
  return rows.filter(isRecord).map((row) => ({
    id: String(row.id ?? ''),
    course_name_id: String(row.course_name_id ?? ''),
    teacher_last_name: String(row.teacher_last_name ?? ''),
    default_academic_term: String(row.default_academic_term ?? '') as ExistingClassRecord['default_academic_term'],
    meeting_slots: Array.isArray(row.meeting_slots)
      ? row.meeting_slots.filter(isRecord).map((slot) => ({ day_type: slot.day_type, period_number: Number(slot.period_number) }) as MeetingSlot)
      : [],
  }))
}

async function countGuestMatches(env: AppEnv, classIds: string[]): Promise<number> {
  if (classIds.length === 0) return 0
  const count = Number(await callInternal(env, 'schedule_import_guest_match_count', { p_class_ids: [...new Set(classIds)] }) ?? 0)
  if (!Number.isInteger(count) || count < 0) throw new Error('Guest match count was invalid.')
  return count
}

async function recordDiagnostic(env: AppEnv, userId: string | null, payload: DiagnosticPayload): Promise<string> {
  if (!userId) throw new Error('Diagnostics require a signed-in administrator.')
  return String(await callAsUser(env, userId, 'record_schedule_import_diagnostic', {
    p_status: payload.status,
    p_model_id: payload.model_id,
    p_thinking_level: payload.thinking_level,
    p_output_token_limit: payload.output_token_limit,
    p_prompt: payload.prompt,
    p_raw_output: payload.raw_output,
    p_parsed_output: payload.parsed_output,
    p_validation_errors: payload.validation_errors,
    p_provider_error: payload.provider_error,
    p_timing_ms: payload.timing_ms,
    p_image_metadata: payload.image_metadata,
  }) ?? '')
}

function dependencies(env: AppEnv, context: ImportAuditContext, readFormData: (request: Request) => Promise<FormData>, fetcher: typeof fetch): ScheduleImportDependencies {
  return {
    geminiApiKey: env.GEMINI_API_KEY?.trim() ?? '',
    allowedOrigins: allowedOrigins(env),
    readFormData,
    resolveRequester: async (token, request) => {
      const requester = await resolveRequester(env, token, request)
      context.user_id = requester.userId
      context.is_guest = requester.userId === null
      return requester
    },
    prepareImport: async (_token, input, requester) => {
      const config = await prepareImport(env, input, requester)
      context.configuration = {
        model_id: config.model_id,
        thinking_level: config.thinking_level,
        output_token_limit: config.output_token_limit,
        retry_incomplete_results: config.retry_incomplete_results,
      }
      return config
    },
    loadCatalog: async () => {
      const records = await loadCatalog(env)
      context.catalog_count = records.length
      return records
    },
    loadClasses: async (_token, _config, courseIds) => {
      context.course_ids_considered = [...new Set(courseIds)].slice(0, 100)
      const records = await loadClasses(env, courseIds)
      context.existing_class_count = records.length
      return records
    },
    countGuestMatches: (classIds) => countGuestMatches(env, classIds),
    // The user comes from the verified session, never from the request.
    recordDiagnostic: (_token, payload) => recordDiagnostic(env, context.user_id, payload),
    fetch: fetchGeminiWithTermDefaults(context, fetcher),
  }
}

// ---------------------------------------------------------------- audit event

function failureStage(errorCode: string | null): string {
  if (!errorCode) return 'unknown'
  if ([
    'method_not_allowed', 'origin_not_allowed', 'authentication_required', 'session_expired', 'account_inactive',
    'multipart_required', 'invalid_form_data', 'invalid_image_count', 'invalid_import_id',
    'invalid_developer_mode', 'invalid_developer_option', 'unsupported_file_type', 'empty_file',
    'image_too_large', 'invalid_image_data',
  ].includes(errorCode)) return 'request_validation'
  if ([
    'authorization_mismatch', 'developer_mode_forbidden', 'developer_overrides_not_allowed',
    'schedule_import_not_configured', 'rate_limit_context_invalid', 'rate_limit_exceeded',
    'invalid_model_configuration',
  ].includes(errorCode)) return 'configuration'
  if (errorCode === 'catalog_unavailable') return 'catalog_loading'
  if (errorCode === 'classes_unavailable') return 'class_matching'
  if (['ai_invalid_response', 'schedule_not_detected', 'schedule_unreadable', 'schedule_periods_missing'].includes(errorCode)) {
    return 'ai_response_validation'
  }
  if (errorCode.startsWith('ai_')) return 'ai_provider_request'
  return 'unknown'
}

function summarizeReviewRows(value: unknown): unknown[] {
  if (!Array.isArray(value)) return []
  return value.slice(0, 30).flatMap((item) => {
    if (!isRecord(item)) return []
    const course = isRecord(item.course) ? item.course : null
    return [{
      source_course_name: typeof item.source_course_name === 'string' ? item.source_course_name : null,
      matched_course: course ? {
        id: typeof course.id === 'string' ? course.id : null,
        name: typeof course.name === 'string' ? course.name : null,
        confidence: typeof course.confidence === 'number' ? course.confidence : null,
      } : null,
      teacher_last_name: typeof item.teacher_last_name === 'string' ? item.teacher_last_name : null,
      term: typeof item.term === 'string' ? item.term : null,
      meeting_slots: Array.isArray(item.meeting_slots) ? item.meeting_slots : [],
      resolution: typeof item.resolution === 'string' ? item.resolution : null,
      existing_class_id: typeof item.existing_class_id === 'string' ? item.existing_class_id : null,
      flags: Array.isArray(item.flags) ? item.flags : [],
      warnings: Array.isArray(item.warnings) ? item.warnings : [],
    }]
  })
}

async function recordBackendImportAudit(env: AppEnv, context: ImportAuditContext, response: Response, logger: Pick<FunctionLogger, 'error'>): Promise<void> {
  if (!context.import_id || !UUID_PATTERN.test(context.import_id)) return
  const responseBody = await response.clone().json().catch(() => null) as unknown
  const body = isRecord(responseBody) ? responseBody : {}
  const succeeded = response.ok
  const errorCode = typeof body.error === 'string' ? body.error : null
  const developer = isRecord(body.developer) ? body.developer : null
  const lastAttempt = context.provider_attempts.at(-1) ?? null
  const metadata = {
    import_id: context.import_id,
    http_status: response.status,
    failure_stage: succeeded ? null : failureStage(errorCode),
    what_was_read: {
      ai_attempts: context.provider_attempts,
      selected_review_rows: summarizeReviewRows(body.rows),
      warnings: Array.isArray(body.warnings) ? body.warnings : [],
    },
    what_was_tried: {
      developer_mode: context.developer_mode,
      image_metadata: context.image_metadata,
      configuration: context.configuration,
      catalog_count: context.catalog_count,
      course_ids_considered: context.course_ids_considered,
      existing_class_count: context.existing_class_count,
      ai_attempt_count: context.provider_attempts.length,
      retry_attempted: context.provider_attempts.length > 1,
      retry_reasons: Array.isArray(body.retry_reasons) ? body.retry_reasons : [],
    },
    failure_cause: succeeded ? null : {
      code: errorCode ?? 'schedule_import_failure',
      message: typeof body.message === 'string' ? body.message : `Schedule importing returned HTTP ${response.status}.`,
      validation_errors: developer && Array.isArray(developer.validation_errors) ? developer.validation_errors : [],
      provider_error: lastAttempt?.provider_error ?? (developer ? developer.provider_error : null),
      provider_parse_error: lastAttempt?.parse_error ?? null,
    },
    result_summary: succeeded ? {
      row_count: Array.isArray(body.rows) ? body.rows.length : 0,
      image_count: typeof body.image_count === 'number' ? body.image_count : context.image_metadata.length,
      processing_duration_ms: typeof body.processing_duration_ms === 'number' ? body.processing_duration_ms : null,
      model: typeof body.model === 'string' ? body.model : context.configuration?.model_id ?? null,
      retry_count: typeof body.retry_count === 'number' ? body.retry_count : Math.max(0, context.provider_attempts.length - 1),
    } : null,
  }

  try {
    await callInternal(env, 'record_schedule_import_backend_event', {
      p_user_id: context.user_id,
      p_import_id: context.import_id,
      p_result: succeeded ? 'succeeded' : 'failed',
      p_metadata: metadata,
    })
  } catch (caught) {
    // The audit event must never replace the importer's own response.
    logger.error('import_audit_failed', errorFields(caught))
  }
}

// ---------------------------------------------------------------- entry point

export const SCHEDULE_IMPORT_UNAVAILABLE = {
  error: 'schedule_import_unavailable',
  message: 'The schedule importer is temporarily unavailable. Try again in a few minutes.',
}

export interface ScheduleImportOptions {
  /** The transport for the Gemini call. Tests replace it. */
  fetch?: typeof fetch
}

export async function scheduleImportRequest(
  request: Request, env: AppEnv, logger: Pick<FunctionLogger, 'error'>, options: ScheduleImportOptions = {},
): Promise<Response> {
  const context = createAuditContext()
  // Parse once, after checking the origin and session.
  const readFormData = async (source: Request) => {
    try {
      const form = await boundedBody(source, MAX_UPLOAD_BYTES).formData()
      captureUploadMetadata(form, context)
      return form
    } catch (error) {
      if (error instanceof RequestError) throw new HttpError(413, 'image_too_large', 'Each screenshot must be 10 MB or smaller.')
      throw error
    }
  }
  const response = await handleScheduleImportRequest(request, dependencies(env, context, readFormData, options.fetch ?? fetch))
  await recordBackendImportAudit(env, context, response, logger)
  return response
}

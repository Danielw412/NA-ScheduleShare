import { Buffer } from 'node:buffer'

/**
 * The screenshot importer: validates the upload, asks Gemini to transcribe
 * the schedule, and resolves every row against the approved course catalogue
 * and the existing class sections. The model's output is untrusted; nothing
 * here writes a schedule (the browser reviews the rows and the database
 * validates the final write).
 *
 * This is the former Supabase Edge Function (supabase/functions/schedule-import/core.ts)
 * with four changes: site origins come from configuration, a request without
 * a session is a guest (there is no publishable key any more), images are
 * base64-encoded natively, and course-name normalisation is memoised. The
 * last two keep an import within a small CPU budget; neither changes a result.
 */

export const DEFAULT_GEMINI_TIMEOUT_MS = 45_000
export const MAX_IMAGE_BYTES = 10 * 1024 * 1024
export const MAX_IMAGES = 3

const IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp'])
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const ADMINISTRATIVE_COURSE_PATTERN = /^(?:(?:9th|10th|11th|12th)\s+grade|grade\s+(?:9|10|11|12)|counselor|case\s*manager|attendance)$/i
const SENSITIVE_KEY_PATTERN = /(?:authorization|token|secret|api.?key|image.?bytes|base64|inline.?data|data)/i

export type DayType = 'A' | 'B'
export type ImportTerm = 'full_year' | 'semester_1' | 'semester_2' | 'unknown'
export type CourseTermPolicy = 'full_year' | 'semester' | 'flexible_attendance' | 'sectioned_attendance' | 'lunch' | 'variable_credit' | 'versioned'
export type ThinkingLevel = 'minimal' | 'low' | 'medium' | 'high'
export type Grade = 9 | 10 | 11 | 12

export interface MeetingSlot {
  day_type: DayType
  period_number: number
}

export interface CourseRecord {
  id: string
  name: string
  aliases?: string[]
  term_policy?: CourseTermPolicy
}

export interface ExistingClassRecord {
  id: string
  course_name_id: string
  teacher_last_name: string
  default_academic_term: Exclude<ImportTerm, 'unknown'>
  meeting_slots: MeetingSlot[]
}

export interface ImportConfiguration {
  user_id: string | null
  grade: Grade | null
  is_guest: boolean
  is_admin: boolean
  bypassed_rate_limit: boolean
  model_id: string
  thinking_level: ThinkingLevel
  output_token_limit: number
  retry_incomplete_results: boolean
}

export interface ImportClassOption {
  id: string
  course_id: string
  teacher_last_name: string
  term: Exclude<ImportTerm, 'unknown'>
  meeting_slots: MeetingSlot[]
  course_term_policy?: CourseTermPolicy
}

export interface ImportReviewRow {
  id: string
  source_course_name: string
  course: { id: string; name: string; confidence: number; term_policy?: CourseTermPolicy } | null
  teacher_last_name: string
  term: ImportTerm
  meeting_slots: MeetingSlot[]
  confidence: number
  warnings: string[]
  flags: Array<'low_confidence' | 'unresolved_course' | 'ambiguous_course' | 'duplicate' | 'incomplete'>
  resolution: 'existing_class' | 'new_class' | 'unresolved_course'
  existing_class_id: string | null
  class_options: ImportClassOption[]
}

export interface ImageMetadata {
  index: number
  mime_type: string
  byte_size: number
}

export interface DeveloperDiagnostics {
  prompt: string
  raw_gemini_output: string | null
  parsed_output: unknown
  validation_errors: string[]
  model: string
  thinking_level: ThinkingLevel
  output_token_limit: number
  timing_ms: number
  image_metadata: ImageMetadata[]
  provider_error: unknown
  diagnostic_log_id: string | null
  diagnostic_log_error?: string
}

export interface ScheduleImportResponse {
  import_id: string
  model: string
  processing_duration_ms: number
  rows: ImportReviewRow[]
  warnings: string[]
  image_count: number
  estimated_grade?: Grade
  shared_student_count?: number
  retry_count?: number
  retry_reasons?: string[]
  developer?: DeveloperDiagnostics
}

export interface DiagnosticPayload {
  status: 'success' | 'validation_error' | 'provider_error'
  model_id: string
  thinking_level: ThinkingLevel
  output_token_limit: number
  prompt: string
  raw_output: string | null
  parsed_output: unknown
  validation_errors: string[]
  provider_error: unknown
  timing_ms: number
  image_metadata: ImageMetadata[]
}

export interface ScheduleImportDependencies {
  geminiApiKey: string
  /** Site origins whose pages may use the importer. */
  allowedOrigins: readonly string[]
  /** `token` is the session token, or an empty string for a signed-out visitor. */
  resolveRequester: (token: string, request: Request) => Promise<{ userId: string | null; guestKey: string | null }>
  prepareImport: (
    token: string,
    input: { developerMode: boolean; modelId: string | null; thinkingLevel: string | null },
    requester: { userId: string | null; guestKey: string | null },
  ) => Promise<ImportConfiguration>
  loadCatalog: (token: string, config: ImportConfiguration) => Promise<CourseRecord[]>
  loadClasses: (token: string, config: ImportConfiguration, courseIds: string[]) => Promise<ExistingClassRecord[]>
  countGuestMatches: (classIds: string[]) => Promise<number>
  recordDiagnostic: (token: string, payload: DiagnosticPayload) => Promise<string>
  /** Parses the upload. The caller can supply its own so the multipart body is read only once. */
  readFormData?: (request: Request) => Promise<FormData>
  fetch?: typeof fetch
  now?: () => number
  randomUUID?: () => string
  timeoutMs?: number
}

interface GeminiRow {
  course: string
  teacher: string
  term: string
  slots: string[]
}

export interface GeminiSchedule {
  schedule: boolean
  issue: string
  rows: GeminiRow[]
}

interface NormalizedGeminiRow {
  source_course_name: string
  teacher_raw: string
  term: ImportTerm
  meeting_slots: MeetingSlot[]
  duplicate: boolean
  term_defaulted: boolean
  term_inferred: boolean
}

interface ImportImage {
  mimeType: string
  file: File
  metadata: ImageMetadata
}

interface CourseMatch {
  kind: 'matched' | 'ambiguous' | 'unresolved'
  course: CourseRecord | null
  score: number
  alternatives: CourseRecord[]
}

export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly validationErrors: string[] = [],
    readonly providerDetails: unknown = null,
    readonly retryAfter?: number,
  ) {
    super(message)
  }
}

export function buildPrompt(): string {
  return `Transcribe the student class schedule visible in the one to three supplied screenshots.

Return only the required structured JSON data. Do not use Markdown, confidence scores, catalogue IDs, or extra fields.

Required shape:
{"schedule":true,"issue":"","rows":[{"course":"AP Biology (CHS)","teacher":"Spak, Jill","term":"FY","slots":["A1","B1","A2"]}]}

Extraction rules:
- Read every visible class from all supplied screenshots.
- Do not depend on fixed column names such as Exp or Period.
- Meeting information may appear in rows, cards, A/B columns, grids, or beside the course.
- Keep course, teacher, term, and meeting information associated with the same visible row or position.
- Never infer periods from row order or visual ordering alone.
- Support visible formats such as P01(A-B), P02(A), P06(B), A Day Period 3, B4, and equivalent formats.
- Convert full-year terms such as 25-26 to FY, semester 1 to S1, and semester 2 to S2.
- Include Lunch and Study Hall.
- "Health & PE" and variations should be canonicalized to "Gym"
- Ignore grade-level, counselor, case-manager, attendance, and other administrative rows.
- Preserve visible course and teacher names exactly. Do not invent, correct, expand, rename, or canonicalize them.
- Return unknown when the term is not visible. Never guess Full Year, Semester 1, or Semester 2 from the course name.
- Preserve the visible top-to-bottom row order within each screenshot. When several screenshots are supplied, preserve screenshot upload order.
- Resolve semester terms as a schedule constraint, not from row order: two distinct courses cannot occupy the same A/B day and period during the same semester.
- When exactly two distinct rows have the same complete set of meeting slots, one row explicitly says semester 1 or semester 2, and the other row has no visible term, assign the other row to the complementary semester. Lunch follows the same rule as every other course; do not special-case a course name.
- When exactly two distinct rows have the same complete A/B meeting slots and neither term is visible, return unknown for both and preserve their visible order. The application will assign the first row to Semester 1 and the second row to Semester 2 only after the course catalogue confirms that both rows support semester scheduling.
- Apply complementary-semester inference only when it is uniquely determined. If several rows conflict, a row explicitly says full year, or the meeting slots are not identical, leave the uncertain term as unknown.
- Never infer a semester from vertical proximity or from two rows merely being near one another.
- Use slot strings in A1 through A9 or B1 through B9 form. Include every explicitly visible A/B meeting slot and remove duplicate slots.
- If the images are not a readable student schedule, return {"schedule":false,"issue":"a short, specific explanation of what is wrong and what the user should recapture","rows":[]}.
- For a readable schedule, issue must be an empty string. For an unreadable, cropped, obstructed, unrelated, or blurry image, issue must explain the visible problem in plain language rather than using a generic failure message.
- Important: for classes that are either only A or only B, mark the class as full year.
- Return only the required structured data.

The following courses normally follow a single/double-period schedule; the course meets for one period on one day of the A/B cycle and two periods on the other day:
  - AP Calculus BC (CHS)
  - Academic Biology
  - Honors Biology
  - Honors Chemistry
  - Academic Chemistry
  - AP Chemistry (CHS)
  - Honors Physics
  - AP Physics 1 & 2 (CHS)
  - AP Physics C
  - AP Biology (CHS)
`
}

export const GEMINI_RESPONSE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    schedule: { type: 'boolean' },
    issue: { type: 'string', maxLength: 280, description: 'Empty for a readable schedule; otherwise a concise, actionable description of the screenshot problem.' },
    rows: {
      type: 'array',
      maxItems: 30,
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          course: { type: 'string', description: 'The visible course name exactly as written.' },
          teacher: { type: 'string', description: 'The visible teacher name exactly as written.' },
          term: { type: 'string', description: 'FY, S1, S2, or unknown.' },
          slots: {
            type: 'array',
            maxItems: 4,
            items: { type: 'string', description: 'An explicit A1-A9 or B1-B9 meeting slot.' },
          },
        },
        required: ['course', 'teacher', 'term', 'slots'],
      },
    },
  },
  required: ['schedule', 'issue', 'rows'],
} as const

/** Encode files in bounded, base64-aligned slices so three large screenshots do not
 * require a second full-size JSON string and byte buffer in the isolate. */
function geminiRequestBody(
  prompt: string, images: ImportImage[],
  config: Pick<ImportConfiguration, 'thinking_level' | 'output_token_limit'>,
  retry?: { previousOutput: string; reasons: string[] },
): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder()
  async function* chunks() {
    yield encoder.encode('{"contents":[{"role":"user","parts":[' + JSON.stringify({ text: prompt }))
    for (const { file, mimeType } of images) {
      yield encoder.encode(',{"inlineData":{"mimeType":' + JSON.stringify(mimeType) + ',"data":"')
      const sliceBytes = 3 * 32 * 1024
      for (let offset = 0; offset < file.size; offset += sliceBytes) {
        const bytes = await file.slice(offset, offset + sliceBytes).arrayBuffer()
        yield encoder.encode(Buffer.from(bytes).toString('base64'))
      }
      yield encoder.encode('"}}')
    }
    yield encoder.encode(']}')
    if (retry) {
      const model = { role: 'model', parts: [{ text: retry.previousOutput }] }
      const followup = { role: 'user', parts: [{ text: `Re-read the screenshots and correct the structured result. The first pass needs another check because: ${retry.reasons.join('; ')}. Return a complete replacement JSON object in the exact required schema. Preserve correct rows, recover any missed visible classes or fields, and resolve only terms that are explicitly visible or uniquely determined by the schedule constraints.` }] }
      yield encoder.encode(',' + JSON.stringify(model) + ',' + JSON.stringify(followup))
    }
    const generationConfig = {
      temperature: 0, maxOutputTokens: config.output_token_limit,
      responseMimeType: 'application/json', responseJsonSchema: GEMINI_RESPONSE_SCHEMA,
      thinkingConfig: { thinkingLevel: config.thinking_level.toUpperCase(), includeThoughts: false },
    }
    yield encoder.encode('],"generationConfig":' + JSON.stringify(generationConfig) + '}')
  }
  const parts = chunks()
  return new ReadableStream({
    async pull(controller) {
      const part = await parts.next()
      if (part.done) controller.close()
      else controller.enqueue(part.value)
    },
    async cancel() { await parts.return(undefined) },
  })
}

export async function handleScheduleImportRequest(
  request: Request,
  dependencies: ScheduleImportDependencies,
): Promise<Response> {
  const requestStartedAt = (dependencies.now ?? Date.now)()
  let responseOrigin: string | null = null
  let token: string | null = null
  let config: ImportConfiguration | null = null
  let developerRequested = false
  let rawOutput: string | null = null
  let parsedOutput: unknown = null
  let imageMetadata: ImageMetadata[] = []
  let importId: string | null = null

  try {
    responseOrigin = allowedOrigin(request, dependencies.allowedOrigins)
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders(responseOrigin) })
    }
    if (request.method !== 'POST') {
      throw new HttpError(405, 'method_not_allowed', 'Use POST for schedule importing.')
    }

    token = getBearerToken(request)
    const requester = await resolveImportRequester(token, request, dependencies)
    const upload = await readUpload(request, dependencies.readFormData)
    importId = upload.importId
    developerRequested = upload.developerMode
    const images = await Promise.all(upload.files.map((file, index) => validateImage(file, index + 1)))
    imageMetadata = images.map((image) => image.metadata)

    config = await dependencies.prepareImport(token, {
      developerMode: upload.developerMode,
      modelId: upload.modelId,
      thinkingLevel: upload.thinkingLevel,
    }, requester)
    validateImportConfiguration(config, requester.userId, upload.developerMode)

    const prompt = buildPrompt()
    const catalog = await dependencies.loadCatalog(token, config)
    validateBackendData(catalog, [])
    rawOutput = await invokeGemini(images, config, dependencies)
    const firstPass = await buildImportPass(rawOutput, token, config, catalog, dependencies)
    let selectedPass = firstPass
    let retryCount = 0
    const retryReasons = reviewIssueReasons(firstPass.rows)
    const responseWarnings: string[] = []
    parsedOutput = firstPass.parsed

    if (config.retry_incomplete_results && retryReasons.length > 0) {
      retryCount = 1
      try {
        const retryOutput = await invokeGemini(images, config, dependencies, {
          previousOutput: rawOutput,
          reasons: retryReasons,
        })
        const retryPass = await buildImportPass(retryOutput, token, config, catalog, dependencies)
        const useRetry = importPassIsBetter(retryPass, firstPass)
        selectedPass = useRetry ? retryPass : firstPass
        rawOutput = useRetry ? retryOutput : rawOutput
        parsedOutput = {
          initial: firstPass.parsed,
          retry: retryPass.parsed,
          selected: useRetry ? 'retry' : 'initial',
        }
        if (!useRetry) responseWarnings.push('Gemini checked the screenshots again, but the first reading remained the safer result.')
      } catch (caught) {
        parsedOutput = {
          initial: firstPass.parsed,
          retry_error: safeErrorMessage(caught),
          selected: 'initial',
        }
        responseWarnings.push('Gemini could not complete the automatic second check, so the first reading was kept for review.')
      }
    }

    const estimatedGrade = selectedPass.estimatedGrade
    const matchedRows = selectedPass.rows
    const sharedStudentCount = config.is_guest
      ? await dependencies.countGuestMatches(matchedRows.flatMap((row) => row.existing_class_id ? [row.existing_class_id] : []))
      : undefined
    const rows = config.is_guest ? concealGuestCampusNames(matchedRows) : matchedRows
    const elapsedMs = Math.max(0, (dependencies.now ?? Date.now)() - requestStartedAt)
    let developer: DeveloperDiagnostics | undefined

    if (upload.developerMode) {
      const diagnostic = await persistDiagnosticSafely(token, dependencies, {
        status: 'success',
        model_id: config.model_id,
        thinking_level: config.thinking_level,
        output_token_limit: config.output_token_limit,
        prompt,
        raw_output: rawOutput,
        parsed_output: parsedOutput,
        validation_errors: [],
        provider_error: null,
        timing_ms: elapsedMs,
        image_metadata: imageMetadata,
      })
      developer = {
        prompt,
        raw_gemini_output: rawOutput,
        parsed_output: parsedOutput,
        validation_errors: [],
        model: config.model_id,
        thinking_level: config.thinking_level,
        output_token_limit: config.output_token_limit,
        timing_ms: elapsedMs,
        image_metadata: imageMetadata,
        provider_error: null,
        diagnostic_log_id: diagnostic.id,
        ...(diagnostic.error ? { diagnostic_log_error: diagnostic.error } : {}),
      }
    }

    return jsonResponse(responseOrigin, 200, {
      import_id: importId,
      model: config.model_id,
      processing_duration_ms: elapsedMs,
      rows,
      warnings: responseWarnings,
      image_count: images.length,
      retry_count: retryCount,
      retry_reasons: retryReasons,
      ...(config.is_guest ? { estimated_grade: estimatedGrade, shared_student_count: sharedStudentCount ?? 0 } : {}),
      ...(developer ? { developer } : {}),
    } satisfies ScheduleImportResponse)
  } catch (caught) {
    const error = toHttpError(caught)
    const validationErrors = error.validationErrors
    const providerError = error.providerDetails
    const elapsedMs = Math.max(0, (dependencies.now ?? Date.now)() - requestStartedAt)
    let developer: DeveloperDiagnostics | undefined

    if (developerRequested && token && config?.is_admin && config.bypassed_rate_limit) {
      const prompt = buildPrompt()
      const status: DiagnosticPayload['status'] = providerError ? 'provider_error' : 'validation_error'
      const diagnostic = await persistDiagnosticSafely(token, dependencies, {
        status,
        model_id: config.model_id,
        thinking_level: config.thinking_level,
        output_token_limit: config.output_token_limit,
        prompt,
        raw_output: rawOutput,
        parsed_output: parsedOutput,
        validation_errors: validationErrors,
        provider_error: providerError,
        timing_ms: elapsedMs,
        image_metadata: imageMetadata,
      })
      developer = {
        prompt,
        raw_gemini_output: rawOutput,
        parsed_output: parsedOutput,
        validation_errors: validationErrors,
        model: config.model_id,
        thinking_level: config.thinking_level,
        output_token_limit: config.output_token_limit,
        timing_ms: elapsedMs,
        image_metadata: imageMetadata,
        provider_error: providerError,
        diagnostic_log_id: diagnostic.id,
        ...(diagnostic.error ? { diagnostic_log_error: diagnostic.error } : {}),
      }
    }

    return jsonResponse(
      responseOrigin,
      error.status,
      {
        error: error.code,
        message: error.message,
        ...(importId ? { import_id: importId } : {}),
        ...(config ? { model: config.model_id } : {}),
        processing_duration_ms: elapsedMs,
        ...(developer ? { developer } : {}),
      },
      error.retryAfter,
    )
  }
}

async function resolveImportRequester(
  token: string,
  request: Request,
  dependencies: ScheduleImportDependencies,
): Promise<{ userId: string | null; guestKey: string | null }> {
  try {
    const requester = await dependencies.resolveRequester(token, request)
    if (requester.userId !== null && !UUID_PATTERN.test(requester.userId)) throw new Error('invalid user result')
    if (requester.userId === null && !/^[0-9a-f]{64}$/.test(requester.guestKey ?? '')) throw new Error('invalid guest result')
    return requester
  } catch (caught) {
    // A specific refusal from the requester lookup (an inactive account) is kept; anything else is an expired session.
    if (caught instanceof HttpError) throw caught
    throw new HttpError(401, 'session_expired', 'Your session has expired. Refresh the page and sign in again.')
  }
}

function validateImportConfiguration(config: ImportConfiguration, userId: string | null, developerMode: boolean): void {
  if (!config
    || config.user_id !== userId
    || config.is_guest !== (userId === null)
    || (config.user_id !== null && !UUID_PATTERN.test(config.user_id))
    || (config.grade !== null && ![9, 10, 11, 12].includes(config.grade))) {
    throw new HttpError(403, 'authorization_mismatch', 'The import authorization context could not be verified.')
  }
  if (!/^gemini-[a-z0-9.-]+$/.test(config.model_id)
    || !isThinkingLevel(config.thinking_level)
    || !Number.isInteger(config.output_token_limit)
    || config.output_token_limit < 256
    || config.output_token_limit > 8192) {
    throw new HttpError(503, 'schedule_import_not_configured', 'Schedule importing is not configured correctly.')
  }
  if (developerMode && (!config.is_admin || !config.bypassed_rate_limit)) {
    throw new HttpError(403, 'developer_mode_forbidden', 'Administrator access is required for AI developer mode.')
  }
  if (!developerMode && config.bypassed_rate_limit) {
    throw new HttpError(503, 'rate_limit_context_invalid', 'The schedule import rate-limit context was invalid.')
  }
  if (config.is_guest && (developerMode || config.is_admin)) {
    throw new HttpError(403, 'developer_mode_forbidden', 'Administrator access is required for AI developer mode.')
  }
}

function validateBackendData(catalog: CourseRecord[], classes: ExistingClassRecord[]): void {
  if (!Array.isArray(catalog) || catalog.length === 0 || catalog.some((course) => (
    !UUID_PATTERN.test(course.id)
    || typeof course.name !== 'string'
    || course.name.trim().length < 2
    || (course.aliases !== undefined && (!Array.isArray(course.aliases) || course.aliases.some((alias) => typeof alias !== 'string' || alias.trim().length < 2)))
    || (course.term_policy !== undefined && !isCourseTermPolicy(course.term_policy))
  ))) {
    throw new HttpError(503, 'catalog_unavailable', 'The course catalogue is temporarily unavailable.')
  }
  if (!Array.isArray(classes) || classes.some((classRecord) => (
    !UUID_PATTERN.test(classRecord.id)
    || !UUID_PATTERN.test(classRecord.course_name_id)
    || typeof classRecord.teacher_last_name !== 'string'
    || !isAcademicTerm(classRecord.default_academic_term)
    || !validNormalizedSlots(classRecord.meeting_slots)
  ))) {
    throw new HttpError(503, 'classes_unavailable', 'Existing classes are temporarily unavailable.')
  }
}

async function readUpload(request: Request, readFormData: (request: Request) => Promise<FormData> = (source) => source.formData()): Promise<{
  files: File[]
  importId: string
  developerMode: boolean
  modelId: string | null
  thinkingLevel: string | null
}> {
  const contentType = request.headers.get('Content-Type') ?? ''
  if (!contentType.toLowerCase().startsWith('multipart/form-data')) {
    throw new HttpError(415, 'multipart_required', 'Upload screenshots as multipart form data.')
  }

  let formData: FormData
  try {
    formData = await readFormData(request)
  } catch (error) {
    if (error instanceof HttpError) throw error
    throw new HttpError(400, 'invalid_form_data', 'The screenshot upload could not be read.')
  }

  const files = formData.getAll('images').filter((value): value is File => value instanceof File)
  if (files.length < 1 || files.length > MAX_IMAGES) {
    throw new HttpError(400, 'invalid_image_count', 'Upload between one and three schedule screenshots.')
  }

  const importId = optionalFormString(formData.get('import_id'))
  if (!importId || !UUID_PATTERN.test(importId)) {
    throw new HttpError(400, 'invalid_import_id', 'The schedule import identifier was invalid.')
  }

  const developerValue = formData.get('developer_mode')
  if (developerValue !== null && developerValue !== 'true' && developerValue !== 'false') {
    throw new HttpError(400, 'invalid_developer_mode', 'The developer-mode setting was invalid.')
  }
  const developerMode = developerValue === 'true'
  const modelId = optionalFormString(formData.get('model'))
  const thinkingLevel = optionalFormString(formData.get('thinking_level'))
  if (!developerMode && (modelId || thinkingLevel)) {
    throw new HttpError(403, 'developer_overrides_not_allowed', 'Model overrides require administrator developer mode.')
  }

  return { files, importId, developerMode, modelId, thinkingLevel }
}

async function validateImage(file: File, index: number): Promise<ImportImage> {
  const mimeType = file.type.toLowerCase()
  if (!IMAGE_TYPES.has(mimeType)) {
    throw new HttpError(415, 'unsupported_file_type', 'Use a PNG, JPEG, or WebP image.')
  }
  if (file.size <= 0) throw new HttpError(400, 'empty_file', 'One of the screenshots is empty.')
  if (file.size > MAX_IMAGE_BYTES) {
    throw new HttpError(413, 'image_too_large', 'Each screenshot must be 10 MB or smaller.')
  }
  const bytes = new Uint8Array(await file.slice(0, 16).arrayBuffer())
  if (!matchesImageSignature(bytes, mimeType)) {
    throw new HttpError(415, 'invalid_image_data', 'One screenshot does not contain valid PNG, JPEG, or WebP data.')
  }
  return {
    mimeType,
    file,
    metadata: { index, mime_type: mimeType, byte_size: file.size },
  }
}

function matchesImageSignature(bytes: Uint8Array, mimeType: string): boolean {
  if (mimeType === 'image/png') {
    const signature = [137, 80, 78, 71, 13, 10, 26, 10]
    return bytes.length >= signature.length && signature.every((value, index) => bytes[index] === value)
  }
  if (mimeType === 'image/jpeg') {
    return bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff
  }
  return bytes.length >= 12
    && String.fromCharCode(...bytes.slice(0, 4)) === 'RIFF'
    && String.fromCharCode(...bytes.slice(8, 12)) === 'WEBP'
}

export async function invokeGemini(
  images: ImportImage[],
  config: ImportConfiguration,
  dependencies: Pick<ScheduleImportDependencies, 'geminiApiKey' | 'fetch' | 'timeoutMs'>,
  retry?: { previousOutput: string; reasons: string[] },
): Promise<string> {
  const apiKey = dependencies.geminiApiKey?.trim()
  if (!apiKey) {
    throw new HttpError(503, 'schedule_import_not_configured', 'Schedule importing is not configured yet.')
  }

  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), dependencies.timeoutMs ?? DEFAULT_GEMINI_TIMEOUT_MS)
  let response: Response
  try {
    response = await (dependencies.fetch ?? fetch)(
      `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(config.model_id)}:generateContent`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': apiKey,
        },
        body: geminiRequestBody(buildPrompt(), images, config, retry),
        signal: controller.signal,
      },
    )
  } catch (caught) {
    clearTimeout(timeout)
    if (caught instanceof DOMException && caught.name === 'AbortError') {
      throw new HttpError(504, 'ai_timeout', 'Schedule recognition timed out. Try again.', [], {
        category: 'timeout',
        message: 'The Gemini request exceeded the configured timeout.',
      })
    }
    throw new HttpError(503, 'ai_unavailable', 'Schedule recognition is temporarily unavailable.', [], {
      category: 'network',
      message: safeErrorMessage(caught),
    })
  } finally {
    clearTimeout(timeout)
  }

  const responseBody = await response.json().catch(() => null) as unknown
  if (!response.ok) {
    const safeProviderError = redactSensitiveValue({ status: response.status, body: responseBody }, [apiKey])
    if (response.status === 429) {
      throw new HttpError(503, 'ai_quota_exceeded', 'Schedule recognition is temporarily at capacity. Try again later.', [], safeProviderError)
    }
    throw new HttpError(502, 'ai_provider_error', 'Gemini could not process the schedule screenshots.', [], safeProviderError)
  }

  const text = geminiResponseText(responseBody)
  if (text === null) {
    throw new HttpError(502, 'ai_invalid_response', 'Schedule recognition returned an incomplete response.', [
      'Gemini did not return a text candidate.',
    ])
  }
  return text
}

function geminiResponseText(value: unknown): string | null {
  if (!isRecord(value) || !Array.isArray(value.candidates) || value.candidates.length === 0) return null
  const candidate = value.candidates[0]
  if (!isRecord(candidate) || !isRecord(candidate.content) || !Array.isArray(candidate.content.parts)) return null
  const parts = candidate.content.parts
    .filter(isRecord)
    .map((part) => typeof part.text === 'string' ? part.text : '')
    .filter(Boolean)
  return parts.length ? parts.join('') : null
}

export function parseGeminiSchedule(rawOutput: string): GeminiSchedule {
  let value: unknown
  try {
    value = JSON.parse(rawOutput.trim())
  } catch {
    throw new HttpError(502, 'ai_invalid_response', 'Schedule recognition returned malformed data.', [
      'The Gemini text candidate was not valid JSON.',
    ])
  }

  const errors: string[] = []
  if (!isRecord(value)) {
    throw new HttpError(502, 'ai_invalid_response', 'Schedule recognition returned malformed data.', [
      'The top-level Gemini output must be an object.',
    ])
  }
  exactKeys(value, ['schedule', 'issue', 'rows'], '$', errors)
  if (typeof value.schedule !== 'boolean') errors.push('$.schedule must be a boolean.')
  if (typeof value.issue !== 'string' || value.issue.length > 280) errors.push('$.issue must be a string no longer than 280 characters.')
  if (value.schedule === false && (typeof value.issue !== 'string' || collapseWhitespace(value.issue).length < 3)) {
    errors.push('$.issue must explain why the screenshot cannot be used when $.schedule is false.')
  }
  if (!Array.isArray(value.rows)) errors.push('$.rows must be an array.')
  if (Array.isArray(value.rows) && value.rows.length > 30) errors.push('$.rows may contain at most 30 rows.')

  const rows: GeminiRow[] = []
  if (Array.isArray(value.rows)) {
    value.rows.forEach((candidate, index) => {
      const path = `$.rows[${index}]`
      if (!isRecord(candidate)) {
        errors.push(`${path} must be an object.`)
        return
      }
      exactKeys(candidate, ['course', 'teacher', 'term', 'slots'], path, errors)
      if (typeof candidate.course !== 'string' || candidate.course.trim().length < 2 || candidate.course.length > 160) {
        errors.push(`${path}.course must be a string from 2 through 160 characters.`)
      }
      if (typeof candidate.teacher !== 'string' || candidate.teacher.length > 200) {
        errors.push(`${path}.teacher must be a string no longer than 200 characters.`)
      }
      if (typeof candidate.term !== 'string' || !normalizeTerm(candidate.term)) {
        errors.push(`${path}.term must be FY, S1, S2, unknown, or an equivalent visible term.`)
      }
      if (!Array.isArray(candidate.slots) || candidate.slots.length === 0 || candidate.slots.length > 4
        || !candidate.slots.every((slot) => typeof slot === 'string')) {
        errors.push(`${path}.slots must contain one through four string slots.`)
      } else {
        try {
          normalizeSlots(candidate.slots)
        } catch (caught) {
          errors.push(...(caught instanceof HttpError ? caught.validationErrors.map((message) => `${path}.slots: ${message}`) : [`${path}.slots are invalid.`]))
        }
      }
      if (errors.some((message) => message.startsWith(path))) return
      rows.push({
        course: collapseWhitespace(candidate.course as string),
        teacher: collapseWhitespace(candidate.teacher as string),
        term: candidate.term as string,
        slots: candidate.slots as string[],
      })
    })
  }

  if (errors.length) {
    throw new HttpError(502, 'ai_invalid_response', 'Schedule recognition returned invalid structured data.', errors)
  }
  return { schedule: value.schedule as boolean, issue: collapseWhitespace(value.issue as string), rows }
}

export function normalizeTerm(value: string): ImportTerm | null {
  const normalized = collapseWhitespace(value).toLowerCase().replace(/[._]/g, ' ')
  if (normalized === '' || normalized === 'unknown' || normalized === 'not visible' || normalized === 'n/a') return 'unknown'
  if (/^(?:fy|full\s*year|\d{2}\s*[-/]\s*\d{2}|fy\s*\/\s*pt)$/.test(normalized)) return 'full_year'
  if (/^(?:s1|sem(?:ester)?\s*1|first\s+semester|1st\s+semester)$/.test(normalized)) return 'semester_1'
  if (/^(?:s2|sem(?:ester)?\s*2|second\s+semester|2nd\s+semester)$/.test(normalized)) return 'semester_2'
  return null
}

function termFromCourseName(value: string): Exclude<ImportTerm, 'unknown'> | null {
  const normalized = collapseWhitespace(value).toLowerCase()
  if (/\(\s*(?:s1|sem(?:ester)?\s*1)\s*\)/.test(normalized)) return 'semester_1'
  if (/\(\s*(?:s2|sem(?:ester)?\s*2)\s*\)/.test(normalized)) return 'semester_2'
  if (/\(\s*(?:fy|full\s*year|fy\s*\/\s*pt)\s*\)/.test(normalized)) return 'full_year'
  return null
}

export function normalizeSlots(values: string[]): MeetingSlot[] {
  const slots: MeetingSlot[] = []
  const errors: string[] = []
  values.forEach((value, index) => {
    const parsed = parseVisibleSlot(value)
    if (parsed.length === 0) errors.push(`slot ${index + 1} (${JSON.stringify(value)}) is not a supported A/B period.`)
    slots.push(...parsed)
  })
  const unique = uniqueSlots(slots)
  if (unique.length === 0) errors.push('At least one explicit meeting slot is required.')
  if (unique.length > 4) errors.push('A class may contain at most four unique meeting slots.')
  if (!validNormalizedSlots(unique)) errors.push('Every slot must use A or B day and a period from 1 through 9.')
  for (const dayType of ['A', 'B'] as const) {
    const periods = unique.filter((slot) => slot.day_type === dayType).map((slot) => slot.period_number).sort((left, right) => left - right)
    if (periods.length > 2) errors.push(`${dayType} day may contain at most two periods.`)
    if (periods.length === 2 && periods[1] !== periods[0] + 1) errors.push(`${dayType} day multiple periods must be consecutive.`)
  }
  if (errors.length) throw new HttpError(502, 'ai_invalid_response', 'Schedule recognition returned invalid meeting slots.', errors)
  return sortSlots(unique)
}

function parseVisibleSlot(value: string): MeetingSlot[] {
  const normalized = collapseWhitespace(value).toUpperCase()
  const powerSchool = normalized.match(/^P?0?([1-9])\s*\(\s*(A\s*[-/]\s*B|A|B)\s*\)$/)
  if (powerSchool) {
    const period = Number(powerSchool[1])
    const days = powerSchool[2].replace(/\s/g, '').length > 1 ? ['A', 'B'] as const : [powerSchool[2].trim() as DayType]
    return days.map((dayType) => ({ day_type: dayType, period_number: period }))
  }
  const dayFirst = normalized.match(/^([AB])(?:\s+DAY)?(?:\s+P(?:ERIOD)?)?\s*0?([1-9])$/)
  if (dayFirst) return [{ day_type: dayFirst[1] as DayType, period_number: Number(dayFirst[2]) }]
  const periodFirst = normalized.match(/^(?:P(?:ERIOD)?\s*)?0?([1-9])\s*\(?\s*([AB])\s*\)?$/)
  if (periodFirst) return [{ day_type: periodFirst[2] as DayType, period_number: Number(periodFirst[1]) }]
  return []
}

function normalizeGeminiRows(schedule: GeminiSchedule): NormalizedGeminiRow[] {
  if (!schedule.schedule) {
    throw new HttpError(422, 'schedule_not_detected', `The screenshot could not be used: ${schedule.issue}`)
  }
  const visibleRows = schedule.rows.filter((row) => !ADMINISTRATIVE_COURSE_PATTERN.test(row.course.trim()))
  if (visibleRows.length === 0) {
    throw new HttpError(422, 'schedule_unreadable', 'No visible schedule classes with explicit periods could be read.')
  }

  const preparedRows = visibleRows.map((row) => {
    const parsedTerm = normalizeTerm(row.term)
    if (!parsedTerm) throw new HttpError(502, 'ai_invalid_response', 'Schedule recognition returned an invalid term.')
    return {
      source_course_name: collapseWhitespace(row.course),
      teacher_raw: collapseWhitespace(row.teacher),
      term: termFromCourseName(row.course) ?? parsedTerm,
      meeting_slots: normalizeSlots(row.slots),
      term_inferred: false,
    }
  })

  const rowsBySlots = new Map<string, typeof preparedRows>()
  for (const row of preparedRows) {
    const key = slotsKey(row.meeting_slots)
    rowsBySlots.set(key, [...(rowsBySlots.get(key) ?? []), row])
  }
  for (const sameSlotRows of rowsBySlots.values()) {
    if (sameSlotRows.length !== 2) continue
    const unknownRows = sameSlotRows.filter((row) => row.term === 'unknown')
    const semesterRows = sameSlotRows.filter((row) => row.term === 'semester_1' || row.term === 'semester_2')
    if (unknownRows.length !== 1 || semesterRows.length !== 1) continue
    if (normalizeCourseName(unknownRows[0].source_course_name) === normalizeCourseName(semesterRows[0].source_course_name)) continue
    unknownRows[0].term = semesterRows[0].term === 'semester_1' ? 'semester_2' : 'semester_1'
    unknownRows[0].term_inferred = true
  }

  const merged = new Map<string, NormalizedGeminiRow>()
  for (const row of preparedRows) {
    const key = `${normalizeCourseName(row.source_course_name)}|${row.teacher_raw.toLowerCase()}|${row.term}|${slotsKey(row.meeting_slots)}`
    const current = merged.get(key)
    if (!current) {
      merged.set(key, {
        source_course_name: row.source_course_name,
        teacher_raw: row.teacher_raw,
        term: row.term,
        meeting_slots: row.meeting_slots,
        duplicate: false,
        term_defaulted: false,
        term_inferred: row.term_inferred,
      })
      continue
    }
    merged.set(key, {
      ...current,
      duplicate: true,
      term_inferred: current.term_inferred || row.term_inferred,
    })
  }
  return [...merged.values()]
}

export function inferGradeFromEnglish(entries: NormalizedGeminiRow[]): Grade {
  const names = entries.map((entry) => normalizeCourseName(entry.source_course_name))
  if (names.some((name) => /\bap(?: english)? literature\b|\bap lit\b/.test(name))) return 12

  const patterns: Array<{ grade: Grade; pattern: RegExp }> = [
    { grade: 12, pattern: /\b(?:english\s+(?:4|12)|applied\s+ela\s+12)\b/ },
    { grade: 11, pattern: /\b(?:english\s+(?:3|11)|applied\s+ela\s+11|ap language)\b/ },
    { grade: 10, pattern: /\b(?:english\s+(?:2|10)|applied\s+ela\s+10)\b/ },
    { grade: 9, pattern: /\b(?:english\s+(?:1|9)|applied\s+ela\s+9)\b/ },
  ]
  return patterns.find(({ pattern }) => names.some((name) => pattern.test(name)))?.grade ?? 11
}

function specialCourseKind(value: string): 'Lunch' | 'Study Hall' | null {
  const normalized = normalizeCourseName(value)
  if (normalized === 'lunch' || normalized === 'lunch nai' || normalized === 'lunch nash') return 'Lunch'
  if (normalized === 'study hall' || normalized === 'study hall nai' || normalized === 'study hall nash') return 'Study Hall'
  return null
}

export function normalizeCampusSpecialCourses(entries: NormalizedGeminiRow[], grade: Grade): NormalizedGeminiRow[] {
  const campus = grade <= 10 ? 'NAI' : 'NASH'
  return entries.map((entry) => {
    const kind = specialCourseKind(entry.source_course_name)
    return kind ? { ...entry, source_course_name: `${kind} - ${campus}` } : entry
  })
}

interface ImportPass {
  parsed: GeminiSchedule
  estimatedGrade: Grade
  rows: ImportReviewRow[]
}

async function buildImportPass(
  rawOutput: string,
  token: string,
  config: ImportConfiguration,
  catalog: CourseRecord[],
  dependencies: ScheduleImportDependencies,
): Promise<ImportPass> {
  const parsed = parseGeminiSchedule(rawOutput)
  const normalizedRows = normalizeGeminiRows(parsed)
  const estimatedGrade = config.grade ?? inferGradeFromEnglish(normalizedRows)
  const campusRows = normalizeCampusSpecialCourses(normalizedRows, estimatedGrade)
  const courseIds = [...new Set(campusRows.flatMap((row) => {
    const match = findCourseMatch(row.source_course_name, catalog, estimatedGrade)
    return match.course ? [match.course.id] : []
  }))]
  const classes = await dependencies.loadClasses(token, config, courseIds)
  validateBackendData(catalog, classes)
  return {
    parsed,
    estimatedGrade,
    rows: buildReviewRows(campusRows, catalog, classes, estimatedGrade, dependencies.randomUUID),
  }
}

function termsOverlap(left: ImportTerm, right: ImportTerm): boolean {
  if (left === 'unknown' || right === 'unknown') return false
  return left === 'full_year' || right === 'full_year' || left === right
}

function rowsConflict(left: ImportReviewRow, right: ImportReviewRow): boolean {
  if (!termsOverlap(left.term, right.term)) return false
  if (left.course?.term_policy === 'lunch' && right.course?.term_policy === 'lunch') return true
  const rightSlots = new Set(right.meeting_slots.map((slot) => `${slot.day_type}:${slot.period_number}`))
  return left.meeting_slots.some((slot) => rightSlots.has(`${slot.day_type}:${slot.period_number}`))
}

function reviewConflictCount(rows: ImportReviewRow[]): number {
  let count = 0
  for (let leftIndex = 0; leftIndex < rows.length; leftIndex += 1) {
    for (let rightIndex = leftIndex + 1; rightIndex < rows.length; rightIndex += 1) {
      if (rowsConflict(rows[leftIndex], rows[rightIndex])) count += 1
    }
  }
  return count
}

function rowNeedsCorrection(row: ImportReviewRow): boolean {
  return row.term === 'unknown'
    || row.flags.includes('unresolved_course')
    || row.flags.includes('ambiguous_course')
    || row.flags.includes('incomplete')
}

function reviewIssueReasons(rows: ImportReviewRow[]): string[] {
  const reasons: string[] = []
  const incompleteCount = rows.filter(rowNeedsCorrection).length
  const conflictCount = reviewConflictCount(rows)
  if (incompleteCount > 0) reasons.push(`${incompleteCount} imported ${incompleteCount === 1 ? 'class is' : 'classes are'} unresolved or incomplete`)
  if (conflictCount > 0) reasons.push(`${conflictCount} semester/day/period ${conflictCount === 1 ? 'conflict remains' : 'conflicts remain'}`)
  return reasons
}

function importPassScore(pass: ImportPass): number {
  return pass.rows.filter(rowNeedsCorrection).length * 10 + reviewConflictCount(pass.rows) * 12
}

function importPassIsBetter(candidate: ImportPass, baseline: ImportPass): boolean {
  const candidateScore = importPassScore(candidate)
  const baselineScore = importPassScore(baseline)
  if (candidateScore !== baselineScore) return candidateScore < baselineScore
  if (candidate.rows.length !== baseline.rows.length) return candidate.rows.length > baseline.rows.length
  const averageConfidence = (pass: ImportPass) => pass.rows.reduce((total, row) => total + row.confidence, 0) / Math.max(1, pass.rows.length)
  return averageConfidence(candidate) > averageConfidence(baseline)
}

function concealGuestCampusNames(rows: ImportReviewRow[]): ImportReviewRow[] {
  return rows.map((row) => {
    const kind = specialCourseKind(row.course?.name ?? row.source_course_name)
    if (!kind) return row
    return {
      ...row,
      source_course_name: kind,
      course: row.course ? { ...row.course, name: kind } : null,
    }
  })
}

/** Results for one catalogue, so a row matched twice in a request (and again in a retry pass) is computed once. */
const courseMatches = new WeakMap<CourseRecord[], Map<string, CourseMatch>>()

export function findCourseMatch(sourceName: string, catalog: CourseRecord[], grade?: Grade): CourseMatch {
  let remembered = courseMatches.get(catalog)
  if (!remembered) {
    remembered = new Map()
    courseMatches.set(catalog, remembered)
  }
  const key = `${grade ?? ''}|${sourceName}`
  let match = remembered.get(key)
  if (!match) {
    match = computeCourseMatch(sourceName, catalog, grade)
    remembered.set(key, match)
  }
  // Callers get their own lists; the remembered result is never handed out for modification.
  return { ...match, alternatives: [...match.alternatives] }
}

interface RankedCourse {
  course: CourseRecord
  /** Position in the catalogue: the tie-breaker of a stable sort. */
  index: number
  score: number
}

/** Whether `left` ranks before `right`: higher score, then name, then catalogue order (what a stable sort by score and name gives). */
function ranksBefore(left: RankedCourse, right: RankedCourse): boolean {
  if (left.score !== right.score) return left.score > right.score
  const byName = left.course.name.localeCompare(right.course.name)
  return byName !== 0 ? byName < 0 : left.index < right.index
}

/**
 * The three best catalogue entries for a screenshot course name, in rank
 * order. Only those three are ever used.
 *
 * The edit distance is by far the costliest part of a score, and most of the
 * catalogue is nowhere near any given name. So each entry first gets an upper
 * bound of its score that needs no edit distance (the distance is at least
 * the difference in length), entries are visited from the highest bound down,
 * and the search stops once the next bound is below the third-best exact
 * score: nothing after it can enter the top three. The result is exactly what
 * scoring and sorting the whole catalogue gives.
 */
function topCourseMatches(source: CourseSource, catalog: CourseRecord[], grade?: Grade): RankedCourse[] {
  const bounds = new Float64Array(catalog.length)
  const order: number[] = []
  for (let index = 0; index < catalog.length; index += 1) {
    const course = catalog[index]
    const name = nameProfile(course.name)
    let bound = courseSimilarity(source, name, false)
    for (const alias of course.aliases ?? []) bound = Math.max(bound, courseSimilarity(source, nameProfile(alias), false))
    bounds[index] = campusAdjustedCourseScore(source, name, bound, grade)
    order.push(index)
  }
  order.sort((left, right) => bounds[right] - bounds[left])

  const top: RankedCourse[] = []
  for (const index of order) {
    // Strictly below: an entry that ties with the third best could still rank ahead of it by name.
    if (top.length === 3 && bounds[index] < top[2].score) break
    const course = catalog[index]
    const name = nameProfile(course.name)
    let rawScore = courseSimilarity(source, name, true)
    for (const alias of course.aliases ?? []) rawScore = Math.max(rawScore, courseSimilarity(source, nameProfile(alias), true))
    const candidate: RankedCourse = { course, index, score: campusAdjustedCourseScore(source, name, rawScore, grade) }
    let position = top.length
    while (position > 0 && ranksBefore(candidate, top[position - 1])) position -= 1
    if (position < 3) {
      top.splice(position, 0, candidate)
      if (top.length > 3) top.pop()
    }
  }
  return top
}

function computeCourseMatch(sourceName: string, catalog: CourseRecord[], grade?: Grade): CourseMatch {
  const ranked = topCourseMatches(courseSource(sourceName), catalog, grade)
  const best = ranked[0]
  const second = ranked[1]
  if (!best) return { kind: 'unresolved', course: null, score: 0, alternatives: [] }
  const margin = best.score - (second?.score ?? 0)
  if (best.score >= 0.995 || (best.score >= 0.93 && margin >= 0.03) || (best.score >= 0.86 && margin >= 0.08)) {
    return { kind: 'matched', course: best.course, score: best.score, alternatives: [] }
  }
  if (best.score >= 0.72 && second && second.score >= 0.68 && margin < 0.08) {
    return {
      kind: 'ambiguous',
      course: null,
      score: best.score,
      alternatives: ranked.slice(0, 3).map((candidate) => candidate.course),
    }
  }
  return { kind: 'unresolved', course: null, score: best.score, alternatives: ranked.slice(0, 3).map((candidate) => candidate.course) }
}

function campusAdjustedCourseScore(source: CourseSource, candidate: NameProfile, score: number, grade?: Grade): number {
  if (!grade) return score
  if (source.namesCampus) return score
  const expectedCampus = grade <= 10 ? 'nai' : 'nash'
  const otherCampus = expectedCampus === 'nai' ? 'nash' : 'nai'
  if (candidate.normalized.endsWith(` ${expectedCampus}`)) return Math.min(1, score + 0.03)
  if (candidate.normalized.endsWith(` ${otherCampus}`)) return Math.max(0, score - 0.03)
  return score
}

function completeLunchMeetingSlots(slots: MeetingSlot[]): MeetingSlot[] {
  if (slots.length !== 1) return slots
  const slot = slots[0]
  return sortSlots([
    slot,
    { day_type: slot.day_type === 'A' ? 'B' : 'A', period_number: slot.period_number },
  ])
}

function buildReviewRows(
  entries: NormalizedGeminiRow[],
  catalog: CourseRecord[],
  classes: ExistingClassRecord[],
  grade: Grade,
  randomUUID: (() => string) | undefined,
): ImportReviewRow[] {
  const matchedEntries = entries.map((entry) => {
    const match = findCourseMatch(entry.source_course_name, catalog, grade)
    const policy = match.course?.term_policy ?? 'full_year'
    const normalizedEntry = match.course && policy === 'lunch'
      ? { ...entry, meeting_slots: completeLunchMeetingSlots(entry.meeting_slots) }
      : entry
    const resolvedEntry = match.course && policy === 'full_year' && normalizedEntry.term === 'unknown'
      ? { ...normalizedEntry, term: 'full_year' as const, term_defaulted: true }
      : normalizedEntry
    return { match, policy, resolvedEntry }
  })

  const entriesBySlots = new Map<string, typeof matchedEntries>()
  for (const entry of matchedEntries) {
    const key = slotsKey(entry.resolvedEntry.meeting_slots)
    entriesBySlots.set(key, [...(entriesBySlots.get(key) ?? []), entry])
  }
  for (const sameSlotEntries of entriesBySlots.values()) {
    if (sameSlotEntries.length !== 2) continue
    const [first, second] = sameSlotEntries
    const slots = first.resolvedEntry.meeting_slots
    const aSlots = slots.filter((slot) => slot.day_type === 'A')
    const bSlots = slots.filter((slot) => slot.day_type === 'B')
    const isSameEveryDayPeriod = slots.length === 2
      && aSlots.length === 1
      && bSlots.length === 1
      && aSlots[0].period_number === bSlots[0].period_number
    const distinctCourses = first.match.course && second.match.course && first.match.course.id !== second.match.course.id
    const bothSupportSemesters = first.policy !== 'full_year' && second.policy !== 'full_year'
    if (!isSameEveryDayPeriod
      || !distinctCourses
      || !bothSupportSemesters
      || first.resolvedEntry.term !== 'unknown'
      || second.resolvedEntry.term !== 'unknown') continue
    first.resolvedEntry = { ...first.resolvedEntry, term: 'semester_1', term_inferred: true }
    second.resolvedEntry = { ...second.resolvedEntry, term: 'semester_2', term_inferred: true }
  }

  return matchedEntries.map(({ match, policy, resolvedEntry }, index) => {
    const options = match.course ? classOptionsFor(match.course, classes) : []
    const courseName = match.course?.name ?? resolvedEntry.source_course_name
    const missingTeacher = !resolvedEntry.teacher_raw && !specialCourseKind(courseName)
    const parsedTeacherLastName = parseTeacherLastName(resolvedEntry.teacher_raw, courseName)
    const existing = match.course
      ? exactClassMatch(resolvedEntry, parsedTeacherLastName, options, policy, missingTeacher)
      : null
    const teacherLastName = missingTeacher && existing ? existing.teacher_last_name : parsedTeacherLastName
    const flags: ImportReviewRow['flags'] = []
    const warnings: string[] = []
    if (match.kind === 'unresolved') flags.push('unresolved_course')
    if (match.kind === 'ambiguous') {
      flags.push('unresolved_course', 'ambiguous_course')
      warnings.push(`Catalogue match is ambiguous among: ${match.alternatives.map((course) => course.name).join(', ')}.`)
    }
    if (match.kind !== 'matched' || match.score < 0.9) flags.push('low_confidence')
    if (resolvedEntry.duplicate) {
      flags.push('duplicate')
      warnings.push('An exact duplicate screenshot row was merged.')
    }
    if (resolvedEntry.term_defaulted) {
      warnings.push('The term was not visible; the catalogue identifies this as a full-year course.')
    }
    if (resolvedEntry.term_inferred) {
      warnings.push('Academic term was inferred from the complementary semester course in the same meeting slot.')
    }
    const formatError = match.course ? courseFormatError(policy, resolvedEntry.term, resolvedEntry.meeting_slots, courseName) : null
    if (resolvedEntry.term === 'unknown') {
      if (!flags.includes('incomplete')) flags.push('incomplete')
      warnings.push('The academic term could not be read confidently.')
    } else if (formatError) {
      if (!flags.includes('incomplete')) flags.push('incomplete')
      warnings.push(formatError)
    }
    if (missingTeacher && !existing) {
    if (!flags.includes('incomplete')) flags.push('incomplete')
    warnings.push('The teacher name could not be read confidently.')
  }
    return {
      id: `import-${index + 1}-${randomUUID ? randomUUID() : crypto.randomUUID()}`,
      source_course_name: resolvedEntry.source_course_name,
      course: match.course ? {
        id: match.course.id,
        name: match.course.name,
        confidence: match.score,
        term_policy: policy,
      } : null,
      teacher_last_name: teacherLastName,
      term: resolvedEntry.term,
      meeting_slots: resolvedEntry.meeting_slots,
      confidence: match.kind === 'matched' ? match.score : Math.min(0.74, Math.max(0.25, match.score)),
      warnings,
      flags,
      resolution: !match.course ? 'unresolved_course' : existing ? 'existing_class' : 'new_class',
      existing_class_id: existing?.id ?? null,
      class_options: options,
    }
  })
}

function courseFormatError(policy: CourseTermPolicy, term: ImportTerm, slots: MeetingSlot[], courseName = ''): string | null {
  if (term === 'unknown') return null
  const aSlots = slots.filter((slot) => slot.day_type === 'A')
  const bSlots = slots.filter((slot) => slot.day_type === 'B')
  const fullYearStudyHallEveryDay = specialCourseKind(courseName) === 'Study Hall'
    && slots.length === 2
    && aSlots.length === 1
    && bSlots.length === 1
    && aSlots[0].period_number === bSlots[0].period_number
  if (policy === 'full_year' && term !== 'full_year') return 'This catalogue course is full year, but the screenshot was read as semester-only.'
  if (policy === 'semester' && term === 'full_year') return 'This half-credit course must be assigned to Semester 1 or Semester 2.'
  if (policy === 'flexible_attendance' || policy === 'sectioned_attendance') {
    if (term === 'full_year' && slots.length !== 1 && !fullYearStudyHallEveryDay) {
      return specialCourseKind(courseName) === 'Study Hall'
        ? 'Full-year Study Hall must meet on one day type or the same period on both A and B days.'
        : 'Full-year Gym, Wellness, or Study Hall must meet only on A days or only on B days.'
    }
    if (term !== 'full_year' && (slots.length !== 2 || aSlots.length !== 1 || bSlots.length !== 1)) {
      return 'Semester Gym, Wellness, or Study Hall must meet every A and B day.'
    }
    if (term !== 'full_year' && aSlots[0]?.period_number !== bSlots[0].period_number) {
      return 'Semester Gym, Wellness, or Study Hall must use the same period every day.'
    }
  }
  if (policy === 'lunch' && (slots.length !== 2 || aSlots.length !== 1 || bSlots.length !== 1 || aSlots[0].period_number !== bSlots[0].period_number)) {
    return 'Lunch must use the same period on every A and B day.'
  }
  return null
}

export function parseTeacherLastName(raw: string, courseName = ''): string {
  if (specialCourseKind(courseName)) return 'N/A'
  let teacher = collapseWhitespace(raw)
    .replace(/^email\s+/i, '')
    .replace(/\s*-\s*rm\s*:\s*.*$/i, '')
    .replace(/\s+room\s*:?.*$/i, '')
    .trim()
  if (/^staff\s*,?\s*unassigned$/i.test(teacher) || !teacher) return 'N/A'
  teacher = teacher.split(',')[0]?.trim() ?? ''
  return teacher || 'N/A'
}

function classOptionsFor(course: CourseRecord, classes: ExistingClassRecord[]): ImportClassOption[] {
  return classes
    .filter((classRecord) => classRecord.course_name_id === course.id)
    .map((classRecord) => ({
      id: classRecord.id,
      course_id: classRecord.course_name_id,
      teacher_last_name: classRecord.teacher_last_name,
      term: classRecord.default_academic_term,
      meeting_slots: sortSlots(classRecord.meeting_slots),
      course_term_policy: course.term_policy ?? 'full_year',
    }))
}

function exactClassMatch(
  entry: NormalizedGeminiRow,
  teacherLastName: string,
  options: ImportClassOption[],
  policy: CourseTermPolicy,
  allowUniqueTeacherFallback = false,
): ImportClassOption | null {
  if (entry.term === 'unknown') return null
  const key = slotsKey(entry.meeting_slots)
  const scheduleMatches = options.filter((option) => (
    policy === 'flexible_attendance'
      ? periodsKey(option.meeting_slots) === periodsKey(entry.meeting_slots)
      : policy === 'lunch'
        ? slotsKey(option.meeting_slots) === key
        : option.term === entry.term && slotsKey(option.meeting_slots) === key
  ))
  const teacherMatch = scheduleMatches.find((option) => (
    collapseWhitespace(option.teacher_last_name).toLowerCase() === teacherLastName.toLowerCase()
  ))
  if (teacherMatch) return teacherMatch
  return allowUniqueTeacherFallback && scheduleMatches.length === 1 ? scheduleMatches[0] : null
}

function periodsKey(slots: MeetingSlot[]): string {
  return [...new Set(slots.map((slot) => slot.period_number))].sort((left, right) => left - right).join(',')
}

/**
 * Matching one screenshot row compares it with every catalogue name and
 * alias. Everything about a name that does not depend on what it is compared
 * with is worked out once and remembered: its normalised form, its words,
 * and its characters as numbers (for the edit distance). The catalogue is the
 * same for every row and nearly the same for every request.
 */
interface NameProfile {
  normalized: string
  /** The distinct words of the normalised name. */
  tokens: Set<string>
  /** The UTF-16 code units of the normalised name. */
  codes: Uint16Array
}

const nameProfiles = new Map<string, NameProfile>()
const MAX_REMEMBERED_NAMES = 5_000

function nameProfile(value: string): NameProfile {
  const remembered = nameProfiles.get(value)
  if (remembered) return remembered
  const normalized = computeNormalizedCourseName(value)
  const codes = new Uint16Array(normalized.length)
  for (let index = 0; index < normalized.length; index += 1) codes[index] = normalized.charCodeAt(index)
  const profile: NameProfile = { normalized, tokens: new Set(normalized.split(' ')), codes }
  if (nameProfiles.size >= MAX_REMEMBERED_NAMES) nameProfiles.clear()
  nameProfiles.set(value, profile)
  return profile
}

function normalizeCourseName(value: string): string {
  return nameProfile(value).normalized
}

function computeNormalizedCourseName(value: string): string {
  const normalized = value
    .normalize('NFKD')
    .toLowerCase()
    .replace(/\(\s*chs\s*\)/g, ' ')
    .replace(/\(\s*(?:sem(?:ester)?\s*[12]|s[12]|fy|full\s*year|fy\s*\/\s*pt)\s*\)\s*\d*/g, ' ')
    .replace(/\bacad\b/g, 'academic')
    .replace(/\bhon\b/g, 'honors')
    .replace(/\bmod\b/g, 'modern')
    .replace(/\bamer\b/g, 'american')
    .replace(/\bpre[\s-]?calc\b/g, 'precalculus')
    .replace(/\bcalc\b/g, 'calculus')
    .replace(/\bcomp\s+sci\b/g, 'computer science')
    .replace(/\bbio\b/g, 'biology')
    .replace(/\bchem\b/g, 'chemistry')
    .replace(/\benvironment\b/g, 'environmental')
    .replace(/\blang\b/g, 'language')
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .replace(/\s+/g, ' ')

  if (/^health (?:and )?(?:p e|pe|physical education|phys ed)(?: \d{1,2})?$/.test(normalized)) return 'gym'
  return normalized
}

/** A screenshot course name, with what only depends on it prepared once. */
interface CourseSource extends NameProfile {
  /** True when the name itself says which campus it belongs to. */
  namesCampus: boolean
  /** Set when the portal cut the name off with an ellipsis. */
  truncation: { normalizedVisible: string; visibleTokenCount: number; partialToken: string; prefix: string } | null
}

function courseSource(sourceName: string): CourseSource {
  const profile = nameProfile(sourceName)
  const trimmed = collapseWhitespace(sourceName)
  let truncation: CourseSource['truncation'] = null
  if (/(?:\.{3,}|…)$/.test(trimmed)) {
    const normalizedVisible = normalizeCourseName(trimmed.replace(/(?:\.{3,}|…)$/, '').trim())
    const visibleTokens = normalizedVisible.split(' ')
    truncation = {
      normalizedVisible,
      visibleTokenCount: visibleTokens.length,
      partialToken: visibleTokens.at(-1) ?? '',
      prefix: visibleTokens.slice(0, -1).join(' '),
    }
  }
  return { ...profile, namesCampus: /(?:^| )(?:nai|nash)(?: |$)/.test(profile.normalized), truncation }
}

/** A cut-off name matches a course whose name starts with what is visible (allowing the last visible word to be partial). */
function truncatedCoursePrefixSimilarity(source: CourseSource, normalizedCandidate: string): number {
  const truncation = source.truncation
  if (!truncation) return 0
  if (!truncation.normalizedVisible || !normalizedCandidate) return 0
  if (normalizedCandidate.startsWith(truncation.normalizedVisible)) return 0.98
  if (truncation.visibleTokenCount < 2) return 0
  if (!truncation.prefix) return 0
  if (normalizedCandidate === truncation.prefix) return 0.98
  if (!normalizedCandidate.startsWith(`${truncation.prefix} `)) return 0
  const nextToken = normalizedCandidate.slice(truncation.prefix.length).trim().split(' ')[0] ?? ''
  return truncation.partialToken.length >= 2 && nextToken.startsWith(truncation.partialToken) ? 0.98 : 0
}

/**
 * How alike a screenshot course name and a catalogue name are, from 0 to 1.
 * With `exact` false the edit distance is replaced by the smallest value it
 * could have (the difference in length), which gives an upper bound of the
 * score at a fraction of the cost; see `topCourseMatches`.
 */
function courseSimilarity(source: CourseSource, candidate: NameProfile, exact: boolean): number {
  const normalizedLeft = source.normalized
  const normalizedRight = candidate.normalized
  if (!normalizedLeft || !normalizedRight) return 0
  if (normalizedLeft === normalizedRight) return 1
  let shared = 0
  for (const token of source.tokens) if (candidate.tokens.has(token)) shared += 1
  const dice = (2 * shared) / (source.tokens.size + candidate.tokens.size)
  const distance = exact ? levenshtein(source.codes, candidate.codes) : Math.abs(normalizedLeft.length - normalizedRight.length)
  const edit = 1 - distance / Math.max(normalizedLeft.length, normalizedRight.length)
  const containment = normalizedLeft.includes(normalizedRight) || normalizedRight.includes(normalizedLeft) ? 0.88 : 0
  return Math.max(truncatedCoursePrefixSimilarity(source, normalizedRight), containment, dice * 0.68 + edit * 0.32)
}

/** One row of the edit-distance table, reused between calls (names are short; it grows if one is not). */
let levenshteinRow = new Uint16Array(128)

/** The edit distance between two names, over their UTF-16 code units. */
function levenshtein(left: Uint16Array, right: Uint16Array): number {
  if (levenshteinRow.length <= right.length) levenshteinRow = new Uint16Array(right.length * 2 + 1)
  const previous = levenshteinRow
  for (let index = 0; index <= right.length; index += 1) previous[index] = index
  for (let leftIndex = 1; leftIndex <= left.length; leftIndex += 1) {
    let diagonal = previous[0]
    previous[0] = leftIndex
    const leftCode = left[leftIndex - 1]
    for (let rightIndex = 1; rightIndex <= right.length; rightIndex += 1) {
      const above = previous[rightIndex]
      const substitution = diagonal + (leftCode === right[rightIndex - 1] ? 0 : 1)
      const insertion = previous[rightIndex - 1] + 1
      const deletion = above + 1
      previous[rightIndex] = substitution < insertion ? (substitution < deletion ? substitution : deletion) : (insertion < deletion ? insertion : deletion)
      diagonal = above
    }
  }
  return previous[right.length]
}

export function redactSensitiveValue(value: unknown, secrets: string[] = []): unknown {
  if (typeof value === 'string') {
    let safe = value
      .replace(/Bearer\s+[A-Za-z0-9._~+/-]+/gi, 'Bearer [REDACTED]')
      .replace(/data:image\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=]+/gi, '[REDACTED IMAGE DATA]')
    for (const secret of secrets.filter(Boolean)) safe = safe.split(secret).join('[REDACTED]')
    return safe.length > 4000 ? `${safe.slice(0, 4000)}…` : safe
  }
  if (Array.isArray(value)) return value.slice(0, 100).map((item) => redactSensitiveValue(item, secrets))
  if (!isRecord(value)) return value
  return Object.fromEntries(Object.entries(value).map(([key, item]) => (
    SENSITIVE_KEY_PATTERN.test(key)
      ? [key, '[REDACTED]']
      : [key, redactSensitiveValue(item, secrets)]
  )))
}

async function persistDiagnosticSafely(
  token: string,
  dependencies: ScheduleImportDependencies,
  payload: DiagnosticPayload,
): Promise<{ id: string | null; error: string | null }> {
  try {
    const id = await dependencies.recordDiagnostic(token, payload)
    return { id: UUID_PATTERN.test(id) ? id : null, error: UUID_PATTERN.test(id) ? null : 'The diagnostic log ID was invalid.' }
  } catch (caught) {
    return { id: null, error: safeErrorMessage(caught) }
  }
}

/** The request's origin when it is a configured site origin, or null when the request has none (not a browser). */
function allowedOrigin(request: Request, allowedOrigins: readonly string[]): string | null {
  const origin = request.headers.get('Origin')?.trim()
  if (!origin) return null
  if (allowedOrigins.includes(origin)) return origin
  throw new HttpError(403, 'origin_not_allowed', 'This origin is not allowed to use schedule importing.')
}

function corsHeaders(origin: string | null): Record<string, string> {
  const headers: Record<string, string> = {
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    Vary: 'Origin',
  }
  if (origin) {
    headers['Access-Control-Allow-Origin'] = origin
    headers['Access-Control-Allow-Methods'] = 'POST, OPTIONS'
    headers['Access-Control-Allow-Headers'] = 'authorization, content-type'
    headers['Access-Control-Max-Age'] = '86400'
  }
  return headers
}

function jsonResponse(origin: string | null, status: number, body: unknown, retryAfter?: number): Response {
  const headers = new Headers(corsHeaders(origin))
  headers.set('Content-Type', 'application/json; charset=utf-8')
  if (retryAfter) headers.set('Retry-After', String(retryAfter))
  return new Response(JSON.stringify(body), { status, headers })
}

/** The session token, or an empty string for a signed-out visitor (guests may import; their result stays in the browser). */
function getBearerToken(request: Request): string {
  const authorization = request.headers.get('Authorization') ?? ''
  if (authorization === '') return ''
  const token = authorization.match(/^Bearer\s+(.+)$/i)?.[1]?.trim()
  if (!token || token.length > 200) throw new HttpError(401, 'session_expired', 'Your session has expired. Refresh the page and sign in again.')
  return token
}

function toHttpError(caught: unknown): HttpError {
  if (caught instanceof HttpError) return caught
  const message = safeErrorMessage(caught)
  const lowered = message.toLowerCase()
  if (lowered.includes('rate_limit_exceeded')) {
    return new HttpError(429, 'rate_limit_exceeded', 'You have reached the schedule import limit. Try again later.')
  }
  if (lowered.includes('developer_mode_administrator_required') || lowered.includes('developer_mode_forbidden')) {
    return new HttpError(403, 'developer_mode_forbidden', 'Administrator access is required for AI developer mode.')
  }
  if (lowered.includes('developer_overrides_not_allowed')) {
    return new HttpError(403, 'developer_overrides_not_allowed', 'Model overrides require administrator developer mode.')
  }
  if (lowered.includes('model_not_enabled') || lowered.includes('model_incompatible') || lowered.includes('thinking_level_unsupported')) {
    return new HttpError(400, 'invalid_model_configuration', 'The selected Gemini model configuration is not enabled or compatible.')
  }
  return new HttpError(500, 'schedule_import_failure', 'Schedule importing failed unexpectedly.')
}

function exactKeys(value: Record<string, unknown>, expected: string[], path: string, errors: string[]): void {
  const actual = Object.keys(value).sort()
  const required = [...expected].sort()
  if (actual.length !== required.length || actual.some((key, index) => key !== required[index])) {
    errors.push(`${path} must contain exactly: ${expected.join(', ')}.`)
  }
}

function optionalFormString(value: File | string | null): string | null {
  if (value === null) return null
  if (typeof value !== 'string') throw new HttpError(400, 'invalid_developer_option', 'A developer option was invalid.')
  const normalized = value.trim()
  return normalized || null
}

function safeErrorMessage(caught: unknown): string {
  if (caught instanceof Error) return String(redactSensitiveValue(caught.message))
  return String(redactSensitiveValue(String(caught)))
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isThinkingLevel(value: unknown): value is ThinkingLevel {
  return value === 'minimal' || value === 'low' || value === 'medium' || value === 'high'
}

function isAcademicTerm(value: unknown): value is Exclude<ImportTerm, 'unknown'> {
  return value === 'full_year' || value === 'semester_1' || value === 'semester_2'
}

function isCourseTermPolicy(value: unknown): value is CourseTermPolicy {
  return value === 'full_year'
    || value === 'semester'
    || value === 'flexible_attendance'
    || value === 'sectioned_attendance'
    || value === 'lunch'
    || value === 'variable_credit'
    || value === 'versioned'
}

function collapseWhitespace(value: string): string {
  return value.trim().replace(/\s+/g, ' ')
}

function validNormalizedSlots(slots: MeetingSlot[]): boolean {
  return Array.isArray(slots) && slots.length >= 1 && slots.length <= 4 && slots.every((slot) => (
    (slot.day_type === 'A' || slot.day_type === 'B')
    && Number.isInteger(slot.period_number)
    && slot.period_number >= 1
    && slot.period_number <= 9
  )) && uniqueSlots(slots).length === slots.length
}

function uniqueSlots(slots: MeetingSlot[]): MeetingSlot[] {
  return [...new Map(slots.map((slot) => [`${slot.day_type}:${slot.period_number}`, slot])).values()]
}

function sortSlots(slots: MeetingSlot[]): MeetingSlot[] {
  return [...slots].sort((left, right) => left.day_type.localeCompare(right.day_type) || left.period_number - right.period_number)
}

function slotsKey(slots: MeetingSlot[]): string {
  return sortSlots(slots).map((slot) => `${slot.day_type}${slot.period_number}`).join(',')
}

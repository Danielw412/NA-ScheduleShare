import { localDate, SCHOOL_TIME_ZONE } from '../../domain/bell/localTime'

/**
 * The newsletter bell-schedule sync (formerly the `bell-schedule-sync` Edge
 * Function, supabase/functions/bell-schedule-sync/core.ts): reads the current
 * week of the public NASH newsletter, asks Gemini to classify each school
 * day, validates the answer deterministically against the source text, and
 * records the outcome through the database claim/finish functions.
 *
 * Runtime-agnostic: the database calls, clock and `fetch` are injected.
 * Administrators start it over HTTP (`handleBellScheduleSyncRequest`); the
 * Worker's cron handler starts the scheduled run in-process
 * (`runBellScheduleSync` with the `scheduled` trigger), so no shared
 * scheduler token exists any more.
 */

export const BELL_SYNC_TIMEOUT_MS = 45_000
export { SCHOOL_TIME_ZONE }

export interface BellSyncClaim {
  claimed: boolean
  reason?: string
  run_id?: string
  model_id?: string | null
  preview?: boolean | null
  school_year_start?: string
  school_year_end?: string
  newsletter_document_url?: string
}

export interface BellSyncExtraction {
  date: string
  day_type: 'A' | 'B' | null
  no_school: boolean
  schedule_key: string
  campus: 'BOTH' | 'NAI' | 'NASH'
  evidence: string
}

export interface BellSyncFinishInput {
  runId: string
  status: 'previewed' | 'succeeded' | 'skipped' | 'failed'
  sourceHash: string | null
  sourceSection: string | null
  rawJson: unknown
  validated: BellSyncExtraction[]
  error: string | null
  timingMs: number
}

export interface BellSyncDependencies {
  geminiApiKey: string
  fetch?: typeof fetch
  now?: () => Date
  timeoutMs?: number
  claim: (actorId: string | null, trigger: 'manual' | 'scheduled', preview: boolean) => Promise<BellSyncClaim>
  finish: (input: BellSyncFinishInput) => Promise<Record<string, unknown>>
}

export interface BellSyncRequestDependencies extends BellSyncDependencies {
  /** Resolves a bearer session to its account, or null when the session is unknown or ended. */
  access: (token: string) => Promise<{ userId: string; admin: boolean } | null>
}

/** A sync outcome: the HTTP status and JSON body the endpoint answers with. */
export interface BellSyncResult {
  status: number
  body: Record<string, unknown>
}

class HttpError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) { super(message) }
}

const knownScheduleKeys = new Set([
  'regular',
  'two_hour_delay',
  'half_day',
  'nash_early_dismissal',
  'nai_early_dismissal',
  'activity_1',
  'activity_2',
  'reverse_activity_1',
  'reverse_activity_2',
  'reverse_activity_3',
])

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

const monthNumbers: Record<string, number> = {
  january: 1, february: 2, march: 3, april: 4, may: 5, june: 6,
  july: 7, august: 8, september: 9, october: 10, november: 11, december: 12,
  jan: 1, feb: 2, mar: 3, apr: 4, jun: 6, jul: 7, aug: 8, sep: 9, sept: 9, oct: 10, nov: 11, dec: 12,
}

function dateFromScheduleHeading(line: string): string | null {
  const match = /^\s*(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday),?\s+(January|February|March|April|May|June|July|August|September|October|November|December|Jan|Feb|Mar|Apr|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)[.]?\s+(\d{1,2})(?:st|nd|rd|th)?[,]?\s+(20\d{2})\b/i.exec(line)
  if (!match) return null
  const month = String(monthNumbers[match[1].toLowerCase()]).padStart(2, '0')
  const date = `${match[3]}-${month}-${match[2].padStart(2, '0')}`
  return validIsoDate(date) ? date : null
}

export function currentEasternWeekBounds(today: string): { start: string; end: string } {
  if (!validIsoDate(today)) throw new HttpError(500, 'invalid_current_date', 'The current Eastern date is invalid.')
  const date = new Date(`${today}T12:00:00Z`)
  const start = addUtcDays(today, -date.getUTCDay())
  return { start, end: addUtcDays(start, 6) }
}

export function currentWeeklyScheduleSection(text: string, weekStart: string, weekEnd: string): string {
  const matches = [...text.matchAll(/\bWeekly Schedule\b/gi)]
  const candidates = matches.map((match, sectionIndex) => {
    const section = text.slice(match.index, matches[sectionIndex + 1]?.index ?? text.length)
    const blocks: string[][] = []
    let currentBlock: string[] | null = null
    for (const line of section.split('\n').slice(1)) {
      const headingDate = dateFromScheduleHeading(line)
      if (headingDate) {
        currentBlock = headingDate >= weekStart && headingDate <= weekEnd ? [line.trim()] : null
        if (currentBlock) blocks.push(currentBlock)
        continue
      }
      if (currentBlock && /^\s*(?:[*\u2022\u25cf\u25aa\u25e6-])\s+\S/.test(line)) currentBlock.push(line.trim())
      else if (currentBlock && line.trim()) currentBlock = null
    }
    return { blocks, sectionIndex }
  }).filter((candidate) => candidate.blocks.length > 0)
    .sort((left, right) => right.blocks.length - left.blocks.length || left.sectionIndex - right.sectionIndex)
  const selected = candidates[0]
  if (!selected) {
    throw new HttpError(422, 'current_week_schedule_missing', `No Weekly Schedule was found for the current week (${weekStart} through ${weekEnd}).`)
  }
  return ['Weekly Schedule', ...selected.blocks.flat()].join('\n').slice(0, 50_000)
}

function googleDocumentId(url: string): string {
  const match = /docs[.]google[.]com\/document\/d\/([A-Za-z0-9_-]+)/.exec(url)
  if (!match) throw new HttpError(500, 'invalid_source_url', 'A configured Google Docs URL is invalid.')
  return match[1]
}

const MAX_DOCUMENT_CHARACTERS = 1_000_000
/** 1,000,000 UTF-16 code units never take more than 3,000,000 bytes of UTF-8, so this cap rejects nothing the character limit accepts. */
const MAX_DOCUMENT_BYTES = 3 * MAX_DOCUMENT_CHARACTERS

function documentTooLarge(): HttpError {
  return new HttpError(502, 'google_docs_too_large', 'A configured Google Doc is too large to process safely.')
}

/** Reads the export without ever holding more than the byte cap, whether or not a Content-Length was sent. */
async function readBoundedDocumentText(response: Response): Promise<string> {
  const reader = response.body?.getReader()
  if (!reader) return ''
  const decoder = new TextDecoder()
  let received = 0
  const parts: string[] = []
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    received += value.byteLength
    if (received > MAX_DOCUMENT_BYTES) {
      await reader.cancel().catch(() => undefined)
      throw documentTooLarge()
    }
    parts.push(decoder.decode(value, { stream: true }))
  }
  parts.push(decoder.decode())
  return parts.join('')
}

/**
 * Removes trailing spaces and tabs from every line. Equivalent to
 * `replace(/[ \t]+\n/g, '\n')` followed by `trim()`, but linear: that regex
 * backtracks quadratically on a long run of blanks without a newline.
 */
function trimLineEnds(text: string): string {
  return text.split('\n').map((line) => {
    let end = line.length
    while (end > 0 && (line.charCodeAt(end - 1) === 32 || line.charCodeAt(end - 1) === 9)) end -= 1
    return end === line.length ? line : line.slice(0, end)
  }).join('\n')
}

export async function fetchPublicGoogleDocumentText(url: string, fetcher: typeof fetch = fetch): Promise<string> {
  const endpoint = new URL(`https://docs.google.com/document/d/${encodeURIComponent(googleDocumentId(url))}/export`)
  endpoint.searchParams.set('format', 'txt')
  const response = await fetcher(endpoint, { headers: { Accept: 'text/plain' } })
  if (!response.ok) throw new HttpError(502, 'google_docs_fetch_failed', `Google Docs could not read a configured source (${response.status}).`)
  const contentLength = Number(response.headers.get('content-length') ?? '0')
  if (contentLength > MAX_DOCUMENT_CHARACTERS) throw documentTooLarge()
  const text = await readBoundedDocumentText(response)
  if (text.length > MAX_DOCUMENT_CHARACTERS) throw documentTooLarge()
  if (/^\s*(?:<!doctype html|<html\b)/i.test(text)) throw new HttpError(502, 'google_docs_not_public', 'A configured Google Doc is not publicly exportable.')
  return trimLineEnds(text.replace(/\r/g, '')).replace(/\n{4,}/g, '\n\n\n').trim()
}

function buildPrompt(sourceSection: string, weekStart: string, weekEnd: string): string {
  return `You extract school-day calendar facts from the North Allegheny NASH newsletter for the current Eastern week only.

The current week begins ${weekStart} (Sunday) and ends ${weekEnd} (Saturday). Never return a date outside this exact range.

Return only a JSON array. Every array item must have exactly these keys:
{"date":"YYYY-MM-DD","day_type":"A|B|UNKNOWN","no_school":false,"schedule_key":"regular","campus":"BOTH","evidence":"exact source quote"}

Extract only explicitly supported dates in the supplied text. For every row:
- date must be YYYY-MM-DD.
- day_type is A, B, or UNKNOWN when not explicitly stated.
- no_school is true only when the source explicitly closes school for that date.
- schedule_key must be one of: ${[...knownScheduleKeys].join(', ')}.
- campus is BOTH unless the source explicitly limits the item to NAI or NASH.
- evidence is a short exact quote from the source that supports the date and schedule/day classification.

Deterministic terminology rules you must follow:
- The exact whole phrase “activity period” means activity_1.
- “Activities Fair” or “Student Activities Fair” alone does not mean an activity bell schedule; keep regular unless another explicit phrase changes the schedule.
- Do not infer a delay, dismissal, activity, reverse activity, or no-school day from unrelated events.
- Do not include dates outside ${weekStart} through ${weekEnd}, even if other dates appear in context.

Current-week Weekly Schedule:
---
${sourceSection}
---`
}

export function buildGeminiBellSyncRequest(sourceSection: string, weekStart: string, weekEnd: string): Record<string, unknown> {
  return {
    contents: [{ role: 'user', parts: [{ text: buildPrompt(sourceSection, weekStart, weekEnd) }] }],
    generationConfig: {
      maxOutputTokens: 8192,
      responseMimeType: 'application/json',
      thinkingConfig: { thinkingLevel: 'HIGH', includeThoughts: false },
    },
  }
}

function geminiResponseText(value: unknown): string {
  if (!isRecord(value) || !Array.isArray(value.candidates) || !isRecord(value.candidates[0])) {
    throw new HttpError(502, 'gemini_invalid_response', 'Gemini did not return a usable candidate.')
  }
  const content = isRecord(value.candidates[0].content) ? value.candidates[0].content : null
  if (!content || !Array.isArray(content.parts)) throw new HttpError(502, 'gemini_invalid_response', 'Gemini returned an incomplete candidate.')
  const text = content.parts.filter(isRecord).map((part) => typeof part.text === 'string' ? part.text : '').join('')
  if (!text) throw new HttpError(502, 'gemini_invalid_response', 'Gemini returned no structured text.')
  return text
}

function geminiProviderErrorDetail(value: unknown): string | null {
  if (!isRecord(value) || !isRecord(value.error)) return null
  const details: string[] = []
  if (typeof value.error.message === 'string') details.push(value.error.message)
  if (Array.isArray(value.error.details)) {
    for (const item of value.error.details) {
      if (!isRecord(item) || !Array.isArray(item.fieldViolations)) continue
      for (const violation of item.fieldViolations) {
        if (!isRecord(violation)) continue
        const field = typeof violation.field === 'string' ? violation.field.trim() : ''
        const description = typeof violation.description === 'string' ? violation.description.trim() : ''
        if (field || description) details.push([field, description].filter(Boolean).join(': '))
      }
    }
  }
  const detail = details.join(' ').replace(/\s+/g, ' ').trim()
  return detail ? detail.slice(0, 500) : null
}

export async function invokeGeminiBellSync(
  modelId: string,
  sourceSection: string,
  weekStart: string,
  weekEnd: string,
  apiKey: string,
  fetcher: typeof fetch = fetch,
  timeoutMs = BELL_SYNC_TIMEOUT_MS,
): Promise<{ providerJson: unknown; rawJson: unknown }> {
  if (!apiKey.trim()) throw new HttpError(503, 'gemini_not_configured', 'The Gemini API key is not configured.')
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const response = await fetcher(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(modelId)}:generateContent`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
      body: JSON.stringify(buildGeminiBellSyncRequest(sourceSection, weekStart, weekEnd)),
      signal: controller.signal,
    })
    const providerJson = await response.json().catch(() => null) as unknown
    if (!response.ok) {
      const detail = geminiProviderErrorDetail(providerJson)
      throw new HttpError(502, 'gemini_provider_error', `Gemini could not extract the newsletter (${response.status})${detail ? `: ${detail}` : '.'}`)
    }
    let rawJson: unknown
    try { rawJson = JSON.parse(geminiResponseText(providerJson)) }
    catch (caught) {
      if (caught instanceof HttpError) throw caught
      throw new HttpError(502, 'gemini_invalid_json', 'Gemini returned malformed structured JSON.')
    }
    return { providerJson, rawJson }
  } catch (caught) {
    if (caught instanceof DOMException && caught.name === 'AbortError') throw new HttpError(504, 'gemini_timeout', 'Gemini extraction timed out.')
    throw caught
  } finally { clearTimeout(timeout) }
}

function normalizeEvidence(value: string): string {
  return value.toLowerCase().replace(/[“”]/g, '"').replace(/[’]/g, "'").replace(/\s+/g, ' ').trim()
}

function validIsoDate(value: string): boolean {
  return /^20\d{2}-\d{2}-\d{2}$/.test(value) && new Date(`${value}T12:00:00Z`).toISOString().slice(0, 10) === value
}

function addUtcDays(value: string, days: number): string {
  const date = new Date(`${value}T12:00:00Z`)
  date.setUTCDate(date.getUTCDate() + days)
  return date.toISOString().slice(0, 10)
}

export function validateBellSyncExtraction(
  value: unknown,
  sourceSection: string,
  schoolYearStart: string,
  schoolYearEnd: string,
  today: string,
): BellSyncExtraction[] {
  if (!Array.isArray(value) || value.length > 30) throw new HttpError(422, 'invalid_extraction', 'Gemini returned an invalid number of calendar rows.')
  const source = normalizeEvidence(sourceSection)
  const week = currentEasternWeekBounds(today)
  const minimumDate = [schoolYearStart, week.start].sort().at(-1) as string
  const maximumDate = [schoolYearEnd, week.end].sort()[0]
  const seen = new Set<string>()
  return value.flatMap((candidate) => {
    if (!isRecord(candidate)) throw new HttpError(422, 'invalid_extraction', 'Gemini returned an invalid calendar row.')
    const date = String(candidate.date ?? '')
    const evidence = String(candidate.evidence ?? '').trim()
    const normalizedEvidence = normalizeEvidence(evidence)
    const rawDayType = candidate.day_type === null ? 'UNKNOWN' : String(candidate.day_type).toUpperCase()
    const dayType = rawDayType === 'UNKNOWN' ? null : rawDayType
    const noSchool = candidate.no_school === true
    const campus = String(candidate.campus ?? 'BOTH').toUpperCase()
    let scheduleKey = String(candidate.schedule_key ?? 'regular').toLowerCase()
    if (!validIsoDate(date)) throw new HttpError(422, 'invalid_date', `Gemini returned an invalid date: ${date || 'unknown'}.`)
    if (date < minimumDate || date > maximumDate) return []
    if (dayType !== null && dayType !== 'A' && dayType !== 'B') throw new HttpError(422, 'invalid_day_type', `Gemini returned an invalid A/B day for ${date}.`)
    if (campus !== 'BOTH' && campus !== 'NAI' && campus !== 'NASH') throw new HttpError(422, 'invalid_campus', `Gemini returned an invalid campus for ${date}.`)
    if (evidence.length > 500) throw new HttpError(422, 'evidence_too_long', `Gemini returned overly long evidence for ${date}.`)
    if (!normalizedEvidence || !source.includes(normalizedEvidence)) throw new HttpError(422, 'unsupported_evidence', `Gemini evidence for ${date} was not found in the source.`)
    const saysActivityPeriod = /\bactivity\s+period\b/i.test(evidence)
    const saysActivitiesFair = /\b(?:student\s+)?activities\s+fair\b/i.test(evidence)
    const saysAnotherBellSchedule = /\b(?:two[- ]hour delay|half[- ]day|early dismissal|activity bell schedule|reverse activity)\b/i.test(evidence)
    if (saysActivityPeriod) scheduleKey = 'activity_1'
    else if (saysActivitiesFair && !saysAnotherBellSchedule) scheduleKey = 'regular'
    if (!knownScheduleKeys.has(scheduleKey)) throw new HttpError(422, 'unknown_schedule_key', `Gemini returned an unknown bell schedule for ${date}.`)
    const uniqueKey = `${date}:${campus}`
    if (seen.has(uniqueKey)) throw new HttpError(422, 'duplicate_extraction_date', `Gemini returned ${date} more than once for ${campus}.`)
    seen.add(uniqueKey)
    return [{ date, day_type: dayType as 'A' | 'B' | null, no_school: noSchool, schedule_key: noSchool ? 'regular' : scheduleKey, campus: campus as BellSyncExtraction['campus'], evidence }]
  })
}

async function sha256(value: string): Promise<string> {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))
  return [...new Uint8Array(bytes)].map((byte) => byte.toString(16).padStart(2, '0')).join('')
}

function easternToday(now: Date): string {
  return localDate(now.toISOString(), SCHOOL_TIME_ZONE)
}

function failureResult(caught: unknown): HttpError {
  return caught instanceof HttpError ? caught : new HttpError(500, 'bell_schedule_sync_failed', 'The bell-schedule detector failed safely.')
}

/**
 * Claims a run and, when the database grants it, performs the sync and
 * records the outcome. Never throws: every failure is recorded on the run
 * (when one was claimed) and returned as `{ error, message }`.
 */
export async function runBellScheduleSync(
  run: { actorId: string | null; trigger: 'manual' | 'scheduled'; preview: boolean },
  dependencies: BellSyncDependencies,
  startedAt: number = Date.now(),
): Promise<BellSyncResult> {
  const preview = run.trigger !== 'scheduled' && run.preview
  let runId: string | null = null
  try {
    const claim = await dependencies.claim(run.actorId, run.trigger, preview)
    if (!claim.claimed) return { status: 202, body: { claimed: false, reason: claim.reason ?? 'not_due' } }
    if (!claim.run_id || !claim.model_id || !claim.school_year_start || !claim.school_year_end || !claim.newsletter_document_url) {
      throw new HttpError(500, 'invalid_sync_claim', 'The database returned an incomplete sync claim.')
    }
    runId = claim.run_id
    const fetcher = dependencies.fetch ?? fetch
    const now = dependencies.now?.() ?? new Date()
    const today = easternToday(now)
    const week = currentEasternWeekBounds(today)
    const newsletterDocumentText = await fetchPublicGoogleDocumentText(claim.newsletter_document_url, fetcher)
    const sourceSection = currentWeeklyScheduleSection(newsletterDocumentText, week.start, week.end)
    const sourceHash = await sha256(sourceSection)
    const gemini = await invokeGeminiBellSync(claim.model_id, sourceSection, week.start, week.end, dependencies.geminiApiKey, fetcher, dependencies.timeoutMs)
    const validated = validateBellSyncExtraction(
      gemini.rawJson,
      sourceSection,
      claim.school_year_start,
      claim.school_year_end,
      today,
    )
    const result = await dependencies.finish({
      runId,
      status: preview ? 'previewed' : 'succeeded',
      sourceHash,
      sourceSection,
      rawJson: gemini.rawJson,
      validated,
      error: null,
      timingMs: Date.now() - startedAt,
    })
    return { status: 200, body: { claimed: true, preview, extraction: validated, ...result } }
  } catch (caught) {
    const error = failureResult(caught)
    if (runId) {
      await dependencies.finish({ runId, status: 'failed', sourceHash: null, sourceSection: null, rawJson: null, validated: [], error: error.message, timingMs: Date.now() - startedAt }).catch(() => undefined)
    }
    return { status: error.status, body: { error: error.code, message: error.message } }
  }
}

function isRecordBody(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {}
}

/**
 * `POST /functions/bell-schedule-sync`: an administrator runs (or previews)
 * the sync. The request body is `{ trigger?: 'manual', preview?: boolean }`;
 * a `scheduled` trigger is refused because only the server's own schedule
 * may start scheduled runs.
 */
export async function handleBellScheduleSyncRequest(
  request: { token: string | null; body: unknown },
  dependencies: BellSyncRequestDependencies,
): Promise<BellSyncResult> {
  const startedAt = Date.now()
  const body = isRecordBody(request.body)
  let actorId: string
  try {
    if (body.trigger === 'scheduled') throw new HttpError(403, 'scheduled_trigger_not_allowed', 'Scheduled bell-schedule detection runs only from the server schedule.')
    if (!request.token) throw new HttpError(401, 'authentication_required', 'Sign in again before running the bell-schedule detector.')
    const access = await dependencies.access(request.token)
    if (!access) throw new HttpError(401, 'authentication_required', 'Sign in again before running the bell-schedule detector.')
    if (!access.admin) throw new HttpError(403, 'administrator_access_required', 'Administrator access is required.')
    actorId = access.userId
  } catch (caught) {
    const error = failureResult(caught)
    return { status: error.status, body: { error: error.code, message: error.message } }
  }
  return runBellScheduleSync({ actorId, trigger: 'manual', preview: body.preview === true }, dependencies, startedAt)
}

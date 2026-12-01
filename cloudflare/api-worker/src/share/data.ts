import type { Envelope } from '../backend'

/**
 * The public share data a share page or preview image may use, and the
 * checks applied to it before use. Anything unexpected fails closed to the
 * same generic "unavailable" value an unknown or revoked link gets, so no
 * response can tell those states apart.
 */

export const SHARE_TOKEN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const MAX_PUBLIC_SCHEDULE_ROWS = 54
/** The bound the former Worker applied to the upstream response body, applied to the serialized result. */
export const MAX_SHARE_RESPONSE_BYTES = 128 * 1024

export interface PublicScheduleRow {
  day_type: 'A' | 'B'
  period_number: number
  course_name: string
  academic_term: 'full_year' | 'semester_1' | 'semester_2'
}

export interface PublicScheduleShare {
  available: boolean
  schedule: PublicScheduleRow[]
}

export const genericShare: PublicScheduleShare = { available: false, schedule: [] }

/**
 * Looks up a share by its (already validated, lower-case) token. In the
 * Worker this is an anonymous `get_public_schedule_share` call on the
 * database; tests pass a fake.
 */
export type ShareSource = (token: string) => Promise<Envelope<unknown>>

function safeRow(value: unknown): PublicScheduleRow | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null
  const row = value as Record<string, unknown>
  if (row.day_type !== 'A' && row.day_type !== 'B') return null
  if (!Number.isInteger(row.period_number) || Number(row.period_number) < 1 || Number(row.period_number) > 9) return null
  if (typeof row.course_name !== 'string' || row.course_name.length > 120 || row.course_name.trim().length === 0) return null
  const academicTerm = row.academic_term
  if (academicTerm !== 'full_year' && academicTerm !== 'semester_1' && academicTerm !== 'semester_2') return null
  return {
    day_type: row.day_type,
    period_number: Number(row.period_number),
    course_name: row.course_name.trim(),
    academic_term: academicTerm,
  }
}

function serializedBytes(value: unknown): number {
  return new TextEncoder().encode(JSON.stringify(value) ?? '').byteLength
}

/** Reduces a `get_public_schedule_share` result to the fields the page may use, or the generic value. */
export function publicShareFrom(value: unknown): PublicScheduleShare {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return genericShare
  if (serializedBytes(value) > MAX_SHARE_RESPONSE_BYTES) return genericShare
  const result = value as Record<string, unknown>
  if (result.available !== true || !Array.isArray(result.schedule)
    || result.schedule.length < 1 || result.schedule.length > MAX_PUBLIC_SCHEDULE_ROWS) return genericShare
  const schedule = result.schedule.map(safeRow).filter((row): row is PublicScheduleRow => row !== null)
  if (schedule.length !== result.schedule.length) return genericShare
  return { available: true, schedule }
}

/**
 * Fetches and checks a share. Failures are logged with a request id and an
 * error name or code only: never the token.
 */
export async function loadPublicShare(token: string, source: ShareSource, requestId?: string): Promise<PublicScheduleShare> {
  try {
    const result = await source(token)
    if (!result.ok) {
      console.error(JSON.stringify({ event: 'public_schedule_fetch_failed', request_id: requestId, error_code: result.error.code }))
      return genericShare
    }
    return publicShareFrom(result.value)
  } catch (error) {
    console.error(JSON.stringify({
      event: 'public_schedule_fetch_failed',
      request_id: requestId,
      error_name: error instanceof Error ? error.name : 'UnknownError',
    }))
    return genericShare
  }
}

import { ApiError, SqlState } from '../../core/errors'
import { charLength } from '../../core/normalize'
import { canonicalUuid, isUuid } from '../../core/values'

/**
 * The Postgres text semantics the bell functions relied on when reading
 * untrusted `jsonb` payloads: the `->>` operator, `jsonb::text`, and casts from
 * text to `date`, `boolean`, `integer` and `uuid` with their exact errors.
 */

type JsonObject = Record<string, unknown>

function isObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

const encoder = new TextEncoder()

/** jsonb stores object keys shortest first, then bytewise. */
function compareJsonbKeys(left: string, right: string): number {
  const a = encoder.encode(left)
  const b = encoder.encode(right)
  if (a.length !== b.length) return a.length - b.length
  for (let index = 0; index < a.length; index += 1) {
    if (a[index] !== b[index]) return a[index] - b[index]
  }
  return 0
}

/** `jsonb::text`: the canonical jsonb output format (`{"a": 1, "b": [1, 2]}`). */
export function jsonbText(value: unknown): string {
  if (value === null || value === undefined) return 'null'
  if (Array.isArray(value)) return `[${value.map((item) => jsonbText(item)).join(', ')}]`
  if (isObject(value)) {
    const keys = Object.keys(value).sort(compareJsonbKeys)
    return `{${keys.map((key) => `${JSON.stringify(key)}: ${jsonbText(value[key])}`).join(', ')}}`
  }
  return JSON.stringify(value)
}

/** `char_length(value::text)` for a jsonb value; NULL counts as 0, as `coalesce(x::text, '')` did. */
export function jsonbTextLength(value: unknown): number {
  return value === null || value === undefined ? 0 : charLength(jsonbText(value))
}

/** `payload ->> key`: the field as text, or null when the payload is not an object, lacks the key, or holds JSON null. */
export function jsonField(payload: unknown, key: string): string | null {
  if (!isObject(payload) || !Object.prototype.hasOwnProperty.call(payload, key)) return null
  const value = payload[key]
  if (value === null || value === undefined) return null
  return typeof value === 'string' ? value : jsonbText(value)
}

/** `payload -> key`: the field as JSON, or null. */
export function jsonValue(payload: unknown, key: string): unknown {
  if (!isObject(payload) || !Object.prototype.hasOwnProperty.call(payload, key)) return null
  return payload[key] ?? null
}

/** `jsonb_typeof(value)`; null for SQL NULL. */
export function jsonbTypeof(value: unknown): string | null {
  if (value === null || value === undefined) return null
  if (Array.isArray(value)) return 'array'
  if (isObject(value)) return 'object'
  return typeof value === 'boolean' ? 'boolean' : typeof value === 'number' ? 'number' : 'string'
}

/** `left(value, count)`: the first `count` characters (code points). */
export function leftChars(value: string, count: number): string {
  let result = ''
  let taken = 0
  for (const character of value) {
    if (taken >= count) break
    result += character
    taken += 1
  }
  return result
}

// ---------------------------------------------------------------- casts

const RELATIVE_DAYS: Record<string, number> = { yesterday: -1, today: 0, tomorrow: 1 }

/**
 * `text::date`. Supports the forms the API receives: `YYYY-MM-DD` (one-digit
 * month/day allowed, optionally followed by a time of day, which is
 * ignored), `YYYYMMDD`, and the special words `epoch`, `today`, `tomorrow`,
 * `yesterday`, case-insensitive with surrounding whitespace. The relative
 * words resolve against `now` in UTC, the API session's time zone. Other
 * Postgres spellings (month names, `infinity`) are rejected as invalid.
 */
export function castDate(value: string, now: string): string {
  const word = value.trim().toLowerCase()
  if (word === 'epoch') return '1970-01-01'
  if (Object.prototype.hasOwnProperty.call(RELATIVE_DAYS, word)) {
    const date = new Date(now)
    date.setUTCDate(date.getUTCDate() + RELATIVE_DAYS[word])
    return date.toISOString().slice(0, 10)
  }
  const match = /^(\d{4})-(\d{1,2})-(\d{1,2})(?:[t ]\d{1,2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:z|[+-]\d{2}(?::?\d{2})?)?)?$/.exec(word)
    ?? /^(\d{4})(\d{2})(\d{2})$/.exec(word)
  if (!match) throw new ApiError('22007', `invalid input syntax for type date: "${value}"`)
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])]
  const probe = new Date(Date.UTC(2000, month - 1, day))
  probe.setUTCFullYear(year)
  if (month < 1 || month > 12 || day < 1 || probe.getUTCMonth() !== month - 1 || probe.getUTCDate() !== day) {
    throw new ApiError('22008', `date/time field value out of range: "${value}"`)
  }
  return `${match[1]}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`
}

/** `text::date` for a nullable value. */
export function castNullableDate(value: string | null, now: string): string | null {
  return value === null ? null : castDate(value, now)
}

const BOOLEAN_WORDS: readonly [string, boolean, number][] = [
  // [word, value, shortest accepted prefix], as Postgres `parse_bool`.
  ['true', true, 1], ['false', false, 1], ['yes', true, 1], ['no', false, 1], ['on', true, 2], ['off', false, 2],
]

/** `text::boolean` (`parse_bool`): case-insensitive words, unique prefixes, `1`/`0`, surrounding whitespace ignored. */
export function castBoolean(value: string): boolean {
  const word = value.trim().toLowerCase()
  if (word === '1') return true
  if (word === '0') return false
  for (const [candidate, result, minimum] of BOOLEAN_WORDS) {
    if (word.length >= minimum && candidate.startsWith(word)) return result
  }
  throw new ApiError(SqlState.invalidText, `invalid input syntax for type boolean: "${value}"`)
}

/** `text::boolean` for a nullable value. */
export function castNullableBoolean(value: string | null): boolean | null {
  return value === null ? null : castBoolean(value)
}

/** `text::integer`. */
export function castInteger(value: string): number {
  if (!/^\s*[+-]?\d+\s*$/.test(value)) throw new ApiError(SqlState.invalidText, `invalid input syntax for type integer: "${value}"`)
  const parsed = Number(value.trim())
  if (parsed < -2147483648 || parsed > 2147483647) throw new ApiError('22003', `value "${value}" is out of range for type integer`)
  return parsed
}

/** `text::uuid`. */
export function castUuid(value: string): string {
  if (!isUuid(value)) throw new ApiError(SqlState.invalidText, `invalid input syntax for type uuid: "${value}"`)
  return canonicalUuid(value)
}

/** `text::uuid` for a nullable value. */
export function castNullableUuid(value: string | null): string | null {
  return value === null ? null : castUuid(value)
}

/** `value ~ '^(?:[01][0-9]|2[0-3]):[0-5][0-9]$'`. */
export function isHoursMinutes(value: string): boolean {
  return /^(?:[01][0-9]|2[0-3]):[0-5][0-9]$/.test(value)
}

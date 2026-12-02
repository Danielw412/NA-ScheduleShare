import { ApiError, SqlState } from './errors'
import type { SqlValue } from '../db/types'

/**
 * Conversions between SQLite storage and the JSON the API returns, plus the
 * argument reader that reproduces how PostgREST converted RPC parameters
 * (JSON body to typed Postgres arguments via `json_to_record`).
 */

// ---------------------------------------------------------------- output

/** SQLite stores booleans as 0/1; the API returns true/false. NULL stays null. */
export function bool(value: unknown): boolean | null {
  if (value === null || value === undefined) return null
  return value === 1 || value === true || value === '1' || value === 'true'
}

/** A boolean that is never null (NULL counts as false, like `coalesce(x, false)`). */
export function truthy(value: unknown): boolean {
  return bool(value) === true
}

/** Parses a JSON/array column. NULL stays null. */
export function fromJson<T = unknown>(value: unknown): T | null {
  if (value === null || value === undefined) return null
  if (typeof value !== 'string') return value as T
  return JSON.parse(value) as T
}

/** Parses a JSON array column, treating NULL as empty. */
export function fromJsonArray<T = unknown>(value: unknown): T[] {
  const parsed = fromJson<unknown>(value)
  return Array.isArray(parsed) ? (parsed as T[]) : []
}

/** Serializes a value for a JSON/array column. `undefined` and `null` store NULL. */
export function toJson(value: unknown): string | null {
  if (value === null || value === undefined) return null
  return JSON.stringify(value)
}

/** 0/1 for a boolean column. */
export function toInt(value: boolean | null | undefined): number | null {
  if (value === null || value === undefined) return null
  return value ? 1 : 0
}

/** Narrowing helper for row values that are text or NULL. */
export function text(value: SqlValue | undefined): string | null {
  return typeof value === 'string' ? value : value === null || value === undefined ? null : String(value)
}

/** Narrowing helper for row values that are numbers or NULL. */
export function num(value: SqlValue | undefined): number | null {
  return typeof value === 'number' ? value : value === null || value === undefined ? null : Number(value)
}

// ---------------------------------------------------------------- input grammars

/** 32 hex digits; Postgres allows a hyphen after any group of four. */
const UUID_PATTERN = /^(?:[0-9a-f]{4}-?){7}[0-9a-f]{4}$/i

/**
 * Postgres input functions skip ASCII whitespace only. JavaScript `trim` and
 * `\s` also strip U+00A0 and other Unicode spaces, which Postgres rejects.
 */
const ASCII_TRIM = /^[\t\n\v\f\r ]+|[\t\n\v\f\r ]+$/g

/** The integer grammar since Postgres 16: decimal, hex, octal or binary, with single underscores between digits. */
const INTEGER_TEXT = /^[\t\n\v\f\r ]*([+-]?)(0[xX](?:_?[0-9a-fA-F])+|0[oO](?:_?[0-7])+|0[bB](?:_?[01])+|\d(?:_?\d)*)[\t\n\v\f\r ]*$/

interface IntegerType {
  name: 'smallint' | 'integer' | 'bigint'
  min: bigint
  max: bigint
}

const SMALLINT: IntegerType = { name: 'smallint', min: -32768n, max: 32767n }
const INTEGER: IntegerType = { name: 'integer', min: -2147483648n, max: 2147483647n }
const BIGINT: IntegerType = { name: 'bigint', min: -9223372036854775808n, max: 9223372036854775807n }

/** Postgres accepts a uuid with or without hyphens (after any four digits), optionally wrapped in braces. */
export function isUuid(value: unknown): value is string {
  if (typeof value !== 'string') return false
  const braced = value.startsWith('{')
  if (braced !== value.endsWith('}')) return false
  return UUID_PATTERN.test(braced ? value.slice(1, -1) : value)
}

/** Canonical lowercase, hyphenated form, as Postgres printed uuids. */
export function canonicalUuid(value: string): string {
  const hex = value.replace(/[-{}]/g, '').toLowerCase()
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

function shown(value: unknown): string {
  return typeof value === 'string' ? value : JSON.stringify(value)
}

function invalidText(typeName: string, value: unknown): ApiError {
  return new ApiError(SqlState.invalidText, `invalid input syntax for type ${typeName}: "${shown(value)}"`)
}

/** Postgres text cannot contain a NUL character. */
function assertNoNul(value: string): string {
  if (value.includes('\u0000')) throw new ApiError('22P05', 'unsupported Unicode escape sequence')
  return value
}

function toUuid(value: unknown): string {
  if (!isUuid(value)) throw invalidText('uuid', value)
  return canonicalUuid(value)
}

/** Parses integer input exactly as Postgres does; null when the text is not an integer. */
function parseInteger(value: unknown): bigint | null {
  if (typeof value === 'number') return Number.isInteger(value) ? BigInt(value) : null
  if (typeof value !== 'string') return null
  const match = INTEGER_TEXT.exec(value)
  if (!match) return null
  const digits = match[2].replace(/_/g, '')
  const magnitude = BigInt(/^0[xXoObB]/.test(digits) ? `0${digits[1].toLowerCase()}${digits.slice(2)}` : digits)
  return match[1] === '-' ? -magnitude : magnitude
}

function toIntegerOfType(value: unknown, type: IntegerType): number {
  const parsed = parseInteger(value)
  if (parsed === null) throw invalidText(type.name, value)
  if (parsed < type.min || parsed > type.max) {
    throw new ApiError('22003', `value "${shown(value)}" is out of range for type ${type.name}`)
  }
  // A bigint beyond 2^53 loses precision here; every bigint parameter of this API is range-checked far below that.
  return Number(parsed)
}

const toSmallInteger = (value: unknown): number => toIntegerOfType(value, SMALLINT)
const toInteger = (value: unknown): number => toIntegerOfType(value, INTEGER)
const toBigInteger = (value: unknown): number => toIntegerOfType(value, BIGINT)

/** Postgres boolean input: ASCII-trimmed, case-insensitive, any unique prefix of true/false/yes/no, on/off, 1/0. */
function toBoolean(value: unknown): boolean {
  if (typeof value === 'boolean') return value
  if (value === 1 || value === 0) return value === 1
  if (typeof value === 'string') {
    const word = value.replace(ASCII_TRIM, '').toLowerCase()
    if (word.length > 0) {
      if ('true'.startsWith(word) || 'yes'.startsWith(word) || word === 'on' || word === '1') return true
      if ('false'.startsWith(word) || 'no'.startsWith(word) || (word.length >= 2 && 'off'.startsWith(word)) || word === '0') return false
    }
  }
  throw invalidText('boolean', value)
}

function toText(value: unknown): string {
  if (typeof value === 'string') return assertNoNul(value)
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  return assertNoNul(JSON.stringify(value))
}

/** Postgres reports unparseable dates and timestamps as 22007 (invalid_datetime_format), not 22P02. */
function invalidDatetime(typeName: string, value: unknown): ApiError {
  return new ApiError('22007', invalidText(typeName, value).message)
}

const DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/
const TIMESTAMP_PATTERN = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(\.\d+)?)?[\t\n\v\f\r ]*(Z|[+-]\d{2}(?::?\d{2})?)?$/i

function assertCalendarDate(year: number, month: number, day: number, original: unknown): void {
  const date = new Date(Date.UTC(year, month - 1, day))
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) {
    throw new ApiError('22008', `date/time field value out of range: "${shown(original)}"`)
  }
}

function toDate(value: unknown): string {
  const match = typeof value === 'string' ? DATE_PATTERN.exec(value.replace(ASCII_TRIM, '')) : null
  if (!match) throw invalidDatetime('date', value)
  assertCalendarDate(Number(match[1]), Number(match[2]), Number(match[3]), value)
  return `${match[1]}-${match[2]}-${match[3]}`
}

function toTimestamp(value: unknown): string {
  const match = typeof value === 'string' ? TIMESTAMP_PATTERN.exec(value.replace(ASCII_TRIM, '')) : null
  if (!match) throw invalidDatetime('timestamp with time zone', value)
  assertCalendarDate(Number(match[1]), Number(match[2]), Number(match[3]), value)
  if (Number(match[4]) > 24 || Number(match[5]) > 59 || Number(match[6] ?? '0') > 60) {
    throw new ApiError('22008', `date/time field value out of range: "${shown(value)}"`)
  }
  // Without an explicit offset Postgres used the session time zone, which was UTC.
  const rawZone = match[8] ? match[8].toUpperCase() : 'Z'
  const zone = rawZone === 'Z' || rawZone.includes(':') ? rawZone : rawZone.length === 3 ? `${rawZone}:00` : `${rawZone.slice(0, 3)}:${rawZone.slice(3)}`
  const parsed = Date.parse(`${match[1]}-${match[2]}-${match[3]}T${match[4]}:${match[5]}:${match[6] ?? '00'}${match[7] ?? ''}${zone}`)
  if (Number.isNaN(parsed)) throw invalidDatetime('timestamp with time zone', value)
  return new Date(parsed).toISOString()
}

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/

/**
 * Postgres rejected a request whose JSON contained a NUL character or an
 * unpaired surrogate anywhere inside it. The Worker runs this on every RPC
 * body before calling the database, so the single database object never
 * spends time walking a hostile payload.
 */
export function assertStorableJson(value: unknown, depth = 0): void {
  if (typeof value === 'string') {
    assertNoNul(value)
    if (LONE_SURROGATE.test(value)) throw new ApiError(SqlState.invalidText, 'invalid input syntax for type json')
    return
  }
  if (value === null || typeof value !== 'object') return
  if (depth > 512) throw new ApiError('54001', 'stack depth limit exceeded')
  if (Array.isArray(value)) {
    for (const item of value) assertStorableJson(item, depth + 1)
    return
  }
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    assertStorableJson(key, depth + 1)
    assertStorableJson(item, depth + 1)
  }
}

interface Optional<T> {
  /** Makes the parameter optional, like a Postgres `DEFAULT`. */
  default: T
}

/**
 * Reads RPC parameters by name.
 *
 * A parameter without `{ default }` must be present in the request (PostgREST
 * could not resolve the function otherwise) but may be JSON null, because
 * Postgres functions accept NULL arguments; handlers decide what NULL means,
 * exactly as the PL/pgSQL did. Readers therefore return `T | null`.
 *
 * Remember that in PL/pgSQL a condition on NULL is not true: `if x not in
 * (...) then raise` does NOT raise for a NULL `x`. Port those branches so a
 * null argument takes the same path it took in the original.
 */
export class Args {
  private readonly values: Record<string, unknown>
  private readonly functionName: string
  private readonly consumed = new Set<string>()

  constructor(functionName: string, input: unknown) {
    this.functionName = functionName
    if (input === null || input === undefined) this.values = {}
    else if (typeof input === 'object' && !Array.isArray(input)) this.values = input as Record<string, unknown>
    else throw new ApiError('PGRST102', 'RPC parameters must be a JSON object')
  }

  /** The parameter names present in the request. */
  names(): string[] {
    return Object.keys(this.values)
  }

  private read<T>(name: string, optional: Optional<T> | undefined, convert: (value: unknown) => T): T | null {
    this.consumed.add(name)
    if (!Object.prototype.hasOwnProperty.call(this.values, name)) {
      if (optional) return optional.default
      throw new ApiError('PGRST202', `Could not find the function public.${this.functionName}(${this.names().sort().join(', ')}) in the schema cache`, {
        hint: `Pass the ${name} parameter.`,
      })
    }
    const value = this.values[name]
    return value === null || value === undefined ? null : convert(value)
  }

  /** Rejects parameter names the function does not declare. Called by the executor after the handler read its parameters. */
  assertNoUnknown(): void {
    const unknown = Object.keys(this.values).filter((key) => !this.consumed.has(key))
    if (unknown.length > 0) {
      throw new ApiError('PGRST202', `Could not find the function public.${this.functionName}(${this.names().sort().join(', ')}) in the schema cache`)
    }
  }

  uuid(name: string, optional?: Optional<string | null>): string | null {
    return this.read(name, optional, toUuid)
  }

  text(name: string, optional?: Optional<string | null>): string | null {
    return this.read(name, optional, toText)
  }

  /** A 32-bit `integer` parameter. */
  int(name: string, optional?: Optional<number | null>): number | null {
    return this.read(name, optional, toInteger)
  }

  /** A 16-bit `smallint` parameter. */
  smallint(name: string, optional?: Optional<number | null>): number | null {
    return this.read(name, optional, toSmallInteger)
  }

  /** A 64-bit `bigint` parameter. */
  bigint(name: string, optional?: Optional<number | null>): number | null {
    return this.read(name, optional, toBigInteger)
  }

  number(name: string, optional?: Optional<number | null>): number | null {
    return this.read(name, optional, (value) => {
      const parsed = typeof value === 'number' ? value : typeof value === 'string' && value.replace(ASCII_TRIM, '') !== '' ? Number(value.replace(ASCII_TRIM, '')) : Number.NaN
      if (!Number.isFinite(parsed)) throw invalidText('numeric', value)
      return parsed
    })
  }

  bool(name: string, optional?: Optional<boolean | null>): boolean | null {
    return this.read(name, optional, toBoolean)
  }

  /** A parameter of a Postgres enum type; `typeName` is used in the error message. */
  enum<T extends string>(name: string, typeName: string, labels: readonly T[], optional?: Optional<T | null>): T | null {
    return this.read(name, optional, (value) => {
      if (typeof value === 'string' && (labels as readonly string[]).includes(value)) return value as T
      throw new ApiError(SqlState.invalidText, `invalid input value for enum ${typeName}: "${shown(value)}"`)
    })
  }

  /**
   * A `json`/`jsonb` parameter: any JSON value, returned as parsed JavaScript.
   * JSON null and SQL NULL both read as null. Request bodies are validated
   * once at the API boundary (`assertStorableJson`), before they reach the
   * database.
   */
  json(name: string, optional?: Optional<unknown>): unknown {
    return this.read(name, optional, (value) => value)
  }

  /** A `timestamptz` parameter, normalized to the stored ISO format. */
  timestamp(name: string, optional?: Optional<string | null>): string | null {
    return this.read(name, optional, toTimestamp)
  }

  /** A `date` parameter (`YYYY-MM-DD`). */
  date(name: string, optional?: Optional<string | null>): string | null {
    return this.read(name, optional, toDate)
  }

  /** A `uuid[]` parameter. NULL elements are preserved. */
  uuidArray(name: string, optional?: Optional<(string | null)[] | null>): (string | null)[] | null {
    return this.read(name, optional, (value) => {
      if (!Array.isArray(value)) throw invalidText('uuid[]', value)
      return value.map((item) => (item === null ? null : toUuid(item)))
    })
  }

  /** A `text[]` parameter. NULL elements are preserved. */
  textArray(name: string, optional?: Optional<(string | null)[] | null>): (string | null)[] | null {
    return this.read(name, optional, (value) => {
      if (!Array.isArray(value)) throw invalidText('text[]', value)
      return value.map((item) => (item === null ? null : toText(item)))
    })
  }

  /** An `integer[]` parameter. NULL elements are preserved. */
  intArray(name: string, optional?: Optional<(number | null)[] | null>): (number | null)[] | null {
    return this.read(name, optional, (value) => {
      if (!Array.isArray(value)) throw invalidText('integer[]', value)
      return value.map((item) => (item === null ? null : toInteger(item)))
    })
  }

  /** A `date[]` parameter. NULL elements are preserved. */
  dateArray(name: string, optional?: Optional<(string | null)[] | null>): (string | null)[] | null {
    return this.read(name, optional, (value) => {
      if (!Array.isArray(value)) throw invalidText('date[]', value)
      return value.map((item) => (item === null ? null : toDate(item)))
    })
  }
}

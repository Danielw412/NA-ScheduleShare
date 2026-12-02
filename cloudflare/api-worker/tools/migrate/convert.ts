import type { ImportValue } from '../../src/admin/import'
import { MigrationError } from './bundle'

/**
 * Conversion of one Postgres value to this schema's representation
 * (`src/db/SCHEMA_NOTES.md`, section b). The exporter selects every column as
 * text (`col::text`, arrays as `array_to_json(col)::text`) in a session with
 * `TimeZone = UTC` and `DateStyle = ISO`, so the input here is Postgres' own
 * text output and does not depend on a client library's type parsers.
 *
 * Every converter throws on a value it cannot represent exactly enough; the
 * export stops rather than skipping or guessing.
 */

export interface SourceColumn {
  name: string
  /** `format_type(atttypid, atttypmod)`, e.g. `timestamp with time zone`, `text[]`, `privacy_setting`. */
  type: string
  /** `pg_type.typtype`: `b` base, `e` enum, `d` domain, ... */
  typtype: string
  /** `pg_type.typcategory` of the column type: `A` for arrays. */
  category: string
}

export type ConverterKind = 'uuid' | 'text' | 'boolean' | 'integer' | 'timestamptz' | 'date' | 'time' | 'json' | 'array' | 'enum'

export interface ConversionStats {
  timestampsTruncated: number
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const TIMESTAMPTZ = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,6}))?\+00$/
const DATE = /^(\d{4})-(\d{2})-(\d{2})$/
const TIME = /^(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,6}))?$/
const INTEGER = /^-?\d+$/

/** Which converter a source column needs, or null when the type is not supported (the export then fails). */
export function converterFor(column: SourceColumn): ConverterKind | null {
  if (column.category === 'A') return column.type === 'text[]' ? 'array' : null
  if (column.typtype === 'e') return 'enum'
  switch (column.type) {
    case 'uuid': return 'uuid'
    case 'text': return 'text'
    case 'boolean': return 'boolean'
    case 'smallint':
    case 'integer':
    case 'bigint': return 'integer'
    case 'timestamp with time zone': return 'timestamptz'
    case 'date': return 'date'
    case 'time without time zone': return 'time'
    case 'json':
    case 'jsonb': return 'json'
    default: return /^character varying(\(\d+\))?$/.test(column.type) ? 'text' : null
  }
}

/** The SQLite column type a converter produces. */
export function targetTypeOf(kind: ConverterKind): 'TEXT' | 'INTEGER' {
  return kind === 'boolean' || kind === 'integer' ? 'INTEGER' : 'TEXT'
}

/** The select expression that yields the column as Postgres text. */
export function selectExpression(column: SourceColumn, quotedName: string): string {
  return column.category === 'A' ? `array_to_json(${quotedName})::text` : `${quotedName}::text`
}

function fail(where: string, problem: string): never {
  // Values themselves are never quoted: they may be names, emails or schedules.
  throw new MigrationError(`${where}: ${problem}`)
}

/** Converts one value. `where` names the table, column and row key for error messages. */
export function convertValue(kind: ConverterKind, raw: string | null, where: string, stats: ConversionStats): ImportValue {
  if (raw === null) return null
  switch (kind) {
    case 'uuid':
      if (!UUID.test(raw)) fail(where, 'not a canonical lowercase UUID.')
      return raw
    case 'text':
    case 'enum':
      if (raw.includes('\u0000')) fail(where, 'text contains a NUL character.')
      return raw
    case 'boolean':
      if (raw === 'true') return 1
      if (raw === 'false') return 0
      return fail(where, 'not a boolean.')
    case 'integer': {
      if (!INTEGER.test(raw)) fail(where, 'not an integer.')
      const value = BigInt(raw)
      if (value > BigInt(Number.MAX_SAFE_INTEGER) || value < BigInt(Number.MIN_SAFE_INTEGER)) fail(where, 'integer outside the exactly representable range (±2^53).')
      return Number(value)
    }
    case 'timestamptz':
      return convertTimestamp(raw, where, stats)
    case 'date': {
      const match = DATE.exec(raw)
      if (!match) fail(where, 'not an ISO date (infinite or BC dates cannot be represented).')
      const probe = new Date(`${raw}T00:00:00.000Z`)
      if (Number.isNaN(probe.getTime()) || probe.toISOString().slice(0, 10) !== raw) fail(where, 'not a valid calendar date.')
      return raw
    }
    case 'time': {
      const match = TIME.exec(raw)
      if (!match) fail(where, 'not a time of day.')
      if (match[4] !== undefined && /[1-9]/.test(match[4])) fail(where, 'time has fractional seconds; the target stores whole seconds.')
      const text = `${match[1]}:${match[2]}:${match[3]}`
      if (text > '24:00:00') fail(where, 'time is past 24:00:00.')
      return text
    }
    case 'json':
      return normalizeJson(raw, where)
    case 'array': {
      const value = parseJson(raw, where)
      if (!Array.isArray(value)) fail(where, 'array did not convert to a JSON array.')
      if (value.some((item) => item !== null && typeof item !== 'string')) fail(where, 'array holds a non-text element.')
      return JSON.stringify(value)
    }
  }
}

function convertTimestamp(raw: string, where: string, stats: ConversionStats): string {
  const match = TIMESTAMPTZ.exec(raw)
  if (!match) fail(where, 'not a finite UTC timestamp (infinity, BC or a non-UTC session offset cannot be represented).')
  const fraction = match[7] ?? ''
  if (fraction.length > 3 && /[1-9]/.test(fraction.slice(3))) stats.timestampsTruncated += 1
  const iso = `${match[1]}-${match[2]}-${match[3]}T${match[4]}:${match[5]}:${match[6]}.${fraction.padEnd(3, '0').slice(0, 3)}Z`
  const probe = new Date(iso)
  if (Number.isNaN(probe.getTime()) || probe.toISOString() !== iso) fail(where, 'not a valid timestamp.')
  return iso
}

function parseJson(raw: string, where: string): unknown {
  try {
    return JSON.parse(raw)
  } catch {
    return fail(where, 'not valid JSON.')
  }
}

/** Every number must survive `JSON.parse`/`JSON.stringify` (finite; integers exact). */
function checkNumbers(value: unknown, where: string): void {
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) fail(where, 'JSON holds a number too large to represent.')
    if (Number.isInteger(value) && !Number.isSafeInteger(value)) fail(where, 'JSON holds an integer outside ±2^53.')
    return
  }
  if (Array.isArray(value)) {
    for (const item of value) checkNumbers(item, where)
    return
  }
  if (value !== null && typeof value === 'object') {
    for (const item of Object.values(value)) checkNumbers(item, where)
  }
}

/** jsonb text, re-serialized compactly the way the Worker writes JSON (`JSON.stringify`). */
export function normalizeJson(raw: string, where: string): string {
  const value = parseJson(raw, where)
  checkNumbers(value, where)
  return JSON.stringify(value)
}

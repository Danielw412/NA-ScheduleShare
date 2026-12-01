import { compareCodePoints } from '../schedule/trigram'

/**
 * The few `jsonb` operators the Schedule Engine functions used, with their
 * Postgres NULL rules. A missing object key is SQL NULL (`undefined` here);
 * a JSON `null` value is the jsonb value `null`, which is not the same thing.
 */

export type JsonObject = Record<string, unknown>

export function isJsonObject(value: unknown): value is JsonObject {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** `jsonb_typeof(value)`; SQL NULL (`undefined`) gives NULL. */
export function jsonbTypeof(value: unknown): 'object' | 'array' | 'string' | 'number' | 'boolean' | 'null' | null {
  if (value === undefined) return null
  if (value === null) return 'null'
  if (Array.isArray(value)) return 'array'
  switch (typeof value) {
    case 'object': return 'object'
    case 'string': return 'string'
    case 'number': return 'number'
    case 'boolean': return 'boolean'
    default: return null
  }
}

/** `value -> key`: the member, or SQL NULL when `value` is not an object or lacks the key. */
export function jsonbField(value: unknown, key: string): unknown {
  if (!isJsonObject(value) || !Object.prototype.hasOwnProperty.call(value, key)) return undefined
  return value[key]
}

/** `value ->> key`: the member as text (strings unquoted, JSON null as SQL NULL). */
export function jsonbFieldText(value: unknown, key: string): string | null {
  return jsonbText(jsonbField(value, key))
}

/** `value #>> '{}'`: a jsonb value as text; JSON null and SQL NULL give NULL. */
export function jsonbText(value: unknown): string | null {
  if (value === undefined || value === null) return null
  if (typeof value === 'string') return value
  return jsonbOutput(value)
}

/** The text form Postgres printed for a jsonb value (`value::text`). */
export function jsonbOutput(value: unknown): string {
  if (value === null || value === undefined) return 'null'
  if (Array.isArray(value)) return `[${value.map((item) => jsonbOutput(item)).join(', ')}]`
  if (isJsonObject(value)) {
    return `{${jsonbKeys(value).map((key) => `${JSON.stringify(key)}: ${jsonbOutput(value[key])}`).join(', ')}}`
  }
  return JSON.stringify(value)
}

/** jsonb stores object keys shortest first, then by bytes. */
function jsonbKeys(value: JsonObject): string[] {
  return Object.keys(value).sort((left, right) => {
    const lengthDifference = new TextEncoder().encode(left).length - new TextEncoder().encode(right).length
    return lengthDifference !== 0 ? lengthDifference : compareCodePoints(left, right)
  })
}

/** `jsonb_strip_nulls(value)`: removes object members whose value is null, at every depth. Array elements are kept. */
export function jsonbStripNulls<T = unknown>(value: T): T {
  return stripNulls(value) as T
}

function stripNulls(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((item) => stripNulls(item))
  if (isJsonObject(value)) {
    const stripped: JsonObject = {}
    for (const [key, member] of Object.entries(value)) {
      if (member === null || member === undefined) continue
      // defineProperty, so a key such as "__proto__" stays data.
      Object.defineProperty(stripped, key, { value: stripNulls(member), enumerable: true, writable: true, configurable: true })
    }
    return stripped
  }
  return value
}

/** Text ordering of the original database (C collation), NULLs last as in an ascending `ORDER BY`. */
export function compareTextNullsLast(left: string | null, right: string | null): number {
  if (left === null || right === null) return left === right ? 0 : left === null ? 1 : -1
  return compareCodePoints(left, right)
}

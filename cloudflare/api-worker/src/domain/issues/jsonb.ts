/**
 * The Postgres `jsonb` and text semantics the issue store relied on, rebuilt
 * on parsed JSON. Request bodies arrive as JSON produced by JavaScript
 * (`JSON.stringify`), so numbers are reasoned about through their shortest
 * JavaScript text, which is exactly the text Postgres parsed.
 */
import { pgLower } from '../../core/normalize'
import { compileLike } from '../access/text'

export type JsonbType = 'object' | 'array' | 'string' | 'number' | 'boolean' | 'null'

/** `jsonb_typeof(value)`; null for a missing value (SQL NULL). */
export function jsonbTypeof(value: unknown): JsonbType | null {
  if (value === undefined) return null
  if (value === null) return 'null'
  if (Array.isArray(value)) return 'array'
  switch (typeof value) {
    case 'string': return 'string'
    case 'number': return 'number'
    case 'boolean': return 'boolean'
    case 'object': return 'object'
    default: return null
  }
}

export function isJsonObject(value: unknown): value is Record<string, unknown> {
  return jsonbTypeof(value) === 'object'
}

/** `value -> 'key'`: the member of an object, undefined (SQL NULL) when absent or not an object. */
export function member(value: unknown, key: string): unknown {
  if (!isJsonObject(value) || !Object.prototype.hasOwnProperty.call(value, key)) return undefined
  return value[key]
}

/** Adds an own property, also for keys such as `__proto__` that plain assignment would treat specially. */
export function setMember(target: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true })
}

/** `jsonb_strip_nulls(value)`: removes null-valued object fields at every depth; null array elements stay. */
export function jsonbStripNulls(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((item) => jsonbStripNulls(item))
  if (isJsonObject(value)) {
    const result: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(value)) {
      if (item === null || item === undefined) continue
      setMember(result, key, jsonbStripNulls(item))
    }
    return result
  }
  return value
}

// ---------------------------------------------------------------- numeric

interface DecimalParts {
  negative: boolean
  /** Integer digits without leading zeros ('' for zero). */
  integer: string
  /** Fraction digits as Postgres keeps them (the numeric's dscale). */
  fraction: string
}

/** Expands a JavaScript number into the plain decimal digits `numeric_in` stored for its JSON text. */
function decimalParts(value: number): DecimalParts {
  const text = String(value)
  const negative = text.startsWith('-')
  const unsigned = negative ? text.slice(1) : text
  const [mantissa, exponentText] = unsigned.split('e')
  const exponent = exponentText === undefined ? 0 : Number(exponentText)
  const [whole, fractional = ''] = mantissa.split('.')
  const digits = whole + fractional
  // Position of the decimal point within `digits` after applying the exponent.
  const point = whole.length + exponent
  let integer: string
  let fraction: string
  if (point <= 0) {
    integer = ''
    fraction = '0'.repeat(-point) + digits
  } else if (point >= digits.length) {
    integer = digits + '0'.repeat(point - digits.length)
    fraction = ''
  } else {
    integer = digits.slice(0, point)
    fraction = digits.slice(point)
  }
  // dscale = written fraction digits minus the exponent, never below zero.
  const scale = Math.max(0, fractional.length - exponent)
  fraction = fraction.padEnd(scale, '0').slice(0, Math.max(scale, 0))
  integer = integer.replace(/^0+/, '')
  return { negative: negative && /[1-9]/.test(integer + fraction), integer, fraction }
}

/** `value #>> '{}'` for a jsonb number: `numeric_out`, plain decimal notation. */
export function numericText(value: number): string {
  const { negative, integer, fraction } = decimalParts(value)
  const text = (integer === '' ? '0' : integer) + (fraction === '' ? '' : `.${fraction}`)
  return negative ? `-${text}` : text
}

/** Bytes of the `numeric` varlena `numeric_in` builds for this number (base-10000 digits, short or long header). */
function numericDatumSize(value: number): number {
  const { integer, fraction } = decimalParts(value)
  const integerPadded = integer.padStart(Math.ceil(integer.length / 4) * 4, '0')
  const fractionPadded = fraction.padEnd(Math.ceil(fraction.length / 4) * 4, '0')
  const all = integerPadded + fractionPadded
  const groups: string[] = []
  for (let index = 0; index < all.length; index += 4) groups.push(all.slice(index, index + 4))
  let first = 0
  while (first < groups.length && /^0+$/.test(groups[first])) first += 1
  let last = groups.length - 1
  while (last >= first && /^0+$/.test(groups[last])) last -= 1
  const digitCount = last >= first ? last - first + 1 : 0
  const weight = digitCount === 0 ? 0 : integerPadded.length / 4 - 1 - first
  const short = fraction.length <= 63 && weight <= 63 && weight >= -64
  return (short ? 6 : 8) + 2 * digitCount
}

// ---------------------------------------------------------------- jsonb size

const encoder = new TextEncoder()

function utf8(value: string): Uint8Array {
  return encoder.encode(value)
}

function compareBytes(left: Uint8Array, right: Uint8Array): number {
  const length = Math.min(left.length, right.length)
  for (let index = 0; index < length; index += 1) {
    if (left[index] !== right[index]) return left[index] - right[index]
  }
  return left.length - right.length
}

function alignToInt(offset: number): number {
  return (offset + 3) & ~3
}

/** Thrown (and caught in `jsonbSizeExceeds`) as soon as a value is known to be larger than the limit. */
const OVER_LIMIT = Symbol('jsonb size over limit')

/**
 * Writes one value into the jsonb buffer layout starting at `offset`; returns
 * the offset after it. Stops early once the offset passes `limit`.
 */
function encodedEnd(value: unknown, offset: number, limit: number): number {
  if (offset > limit) throw OVER_LIMIT
  if (Array.isArray(value)) {
    let end = alignToInt(offset) + 4 + 4 * value.length
    for (const item of value) end = encodedEnd(item, end, limit)
    return end
  }
  if (isJsonObject(value)) {
    // Keys are stored sorted by byte length, then bytes; all keys first, then the values in the same order.
    const entries = Object.entries(value).map(([key, item]) => ({ key: utf8(key), item }))
    entries.sort((left, right) => left.key.length - right.key.length || compareBytes(left.key, right.key))
    let end = alignToInt(offset) + 4 + 8 * entries.length
    for (const entry of entries) end += entry.key.length
    for (const entry of entries) end = encodedEnd(entry.item, end, limit)
    return end
  }
  if (typeof value === 'string') return offset + utf8(value).length
  if (typeof value === 'number') return alignToInt(offset) + numericDatumSize(value)
  return offset
}

/**
 * `pg_column_size(value)` of an uncompressed jsonb datum: the 4-byte varlena
 * header plus the binary container. A top-level scalar is stored as a
 * one-element array.
 */
export function jsonbSize(value: unknown, limit = Number.POSITIVE_INFINITY): number {
  const container = Array.isArray(value) || isJsonObject(value) ? value : [value]
  return encodedEnd(container, 4, limit)
}

/** `pg_column_size(value) > limit`, without measuring more of an oversized value than needed. */
export function jsonbSizeExceeds(value: unknown, limit: number): boolean {
  try {
    return jsonbSize(value, limit) > limit
  } catch (error) {
    if (error === OVER_LIMIT) return true
    throw error
  }
}

// ---------------------------------------------------------------- text

export { pgLower }

/** Postgres `left(value, count)`: the first `count` characters (code points). */
export function leftChars(value: string, count: number): string {
  if (value.length <= count) return value
  let result = ''
  let taken = 0
  for (const character of value) {
    if (taken >= count) break
    result += character
    taken += 1
  }
  return result
}

/**
 * `value ILIKE pattern` with the default `\` escape, folding case like
 * `lower()`. Matched iteratively (no regular expression), so a pattern with
 * many `%` cannot make the single database spend unbounded time. A lone
 * backslash at the end of the pattern is taken literally.
 */
export function ilike(value: string, pattern: string): boolean {
  const characters = [...pgLower(pattern)]
  let escaped = ''
  for (let index = 0; index < characters.length; index += 1) {
    const character = characters[index]
    if (character !== '\\') {
      escaped += character
    } else if (index + 1 < characters.length) {
      index += 1
      escaped += `\\${characters[index]}`
    } else {
      escaped += '\\\\'
    }
  }
  return compileLike(escaped)(pgLower(value))
}

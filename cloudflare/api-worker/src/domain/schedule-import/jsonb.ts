import { isJsonObject, jsonbField } from '../schedule-engine/jsonb'

/**
 * The jsonb operators the import functions used that the shared helpers in
 * `schedule-engine/jsonb.ts` do not cover. As there, `undefined` stands for
 * SQL NULL and `null` for the jsonb value `null`.
 */

/** Defines a member as data, so a key such as "__proto__" is stored like any other. */
function defineMember(target: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true })
}

/**
 * `left || right` for jsonb: two objects merge (the right side wins), two
 * arrays concatenate, and otherwise the non-array side is wrapped in an array
 * and the two are concatenated. SQL NULL on either side gives SQL NULL.
 */
export function jsonbConcat(left: unknown, right: unknown): unknown {
  if (left === undefined || right === undefined) return undefined
  if (isJsonObject(left) && isJsonObject(right)) {
    const merged: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(left)) defineMember(merged, key, value)
    for (const [key, value] of Object.entries(right)) defineMember(merged, key, value)
    return merged
  }
  const leftItems = Array.isArray(left) ? left : [left]
  const rightItems = Array.isArray(right) ? right : [right]
  return [...leftItems, ...rightItems]
}

/**
 * `value #> '{a,b,...}'`: follows object keys (or array indexes written as
 * integers). SQL NULL when a step is missing or the value there is not a
 * container; a JSON `null` at the end of the path is returned as `null`.
 */
export function jsonbPath(value: unknown, path: readonly string[]): unknown {
  let current: unknown = value
  for (const step of path) {
    if (Array.isArray(current)) {
      if (!/^-?\d+$/.test(step)) return undefined
      const index = Number(step) < 0 ? current.length + Number(step) : Number(step)
      current = index >= 0 && index < current.length ? current[index] : undefined
    } else {
      current = jsonbField(current, step)
    }
    if (current === undefined) return undefined
  }
  return current
}

/** `coalesce(value, fallback)` over jsonb values: only SQL NULL is replaced, a JSON `null` is kept. */
export function coalesceJsonb(...values: unknown[]): unknown {
  for (const value of values) if (value !== undefined) return value
  return undefined
}

/** `jsonb_build_object(...)`: SQL NULL arguments become JSON `null`. */
export function jsonbBuildObject(entries: Record<string, unknown>): Record<string, unknown> {
  const built: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(entries)) defineMember(built, key, value === undefined ? null : value)
  return built
}

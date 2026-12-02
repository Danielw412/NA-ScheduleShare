/**
 * Text normalization shared by every domain. Each function is the exact
 * TypeScript equivalent of the Postgres function named in its comment; do not
 * add one-off normalization elsewhere.
 *
 * Case folding must happen here, in JavaScript: SQLite's `lower()`, `upper()`
 * and `LIKE` only fold ASCII, while Postgres folded all of Unicode. Use
 * `pgLower` / `pgUpper`, never `String.prototype.toLowerCase` directly.
 */

/**
 * The characters the original database treated as whitespace (`\s`,
 * `[[:space:]]`), measured against it. It is NOT JavaScript's `\s`: U+0085 is
 * included, while the no-break spaces (U+00A0, U+2007, U+202F), U+1680 and
 * U+FEFF are not. Names are split and masked on whitespace, so using the wrong
 * class changes what a viewer can see.
 */
export const PG_SPACE_CLASS = '\\t\\n\\v\\f\\r \\u0085\\u2000-\\u2006\\u2008-\\u200a\\u2028\\u2029\\u205f\\u3000'

/** Postgres `\s+` (global, for `replace`). */
export const PG_WHITESPACE_RUN = new RegExp(`[${PG_SPACE_CLASS}]+`, 'gu')

/** Postgres `\s+` (not global, for `split` and `test`). */
export const PG_WHITESPACE = new RegExp(`[${PG_SPACE_CLASS}]+`, 'u')

/** Postgres `trim(value)`: strips spaces only (not tabs or newlines). */
export function trimSpaces(value: string): string {
  return value.replace(/^ +| +$/g, '')
}

/** `regexp_replace(trim(coalesce(value, '')), '\s+', ' ', 'g')`. */
export function collapseWhitespace(value: string | null | undefined): string {
  return trimSpaces(value ?? '').replace(PG_WHITESPACE_RUN, ' ')
}

/**
 * Postgres `lower()`: each character is mapped on its own. JavaScript's
 * `toLowerCase()` is context sensitive (a final Greek sigma becomes "ς") and
 * can expand one character into several; Postgres does neither.
 */
export function pgLower(value: string): string {
  let result = ''
  // U+0130 (dotted capital I) lowercases to a plain "i" in Postgres; JavaScript yields two characters.
  for (const character of value) result += character === '\u0130' ? 'i' : simpleCase(character, character.toLowerCase())
  return result
}

/** Postgres `upper()`, with the same per-character rule as `pgLower`. */
export function pgUpper(value: string): string {
  let result = ''
  for (const character of value) result += simpleCase(character, character.toUpperCase())
  return result
}

/** Keeps a case mapping only when it is still a single character ("ß" does not become "SS"). */
function simpleCase(original: string, mapped: string): string {
  return [...mapped].length === 1 ? mapped : original
}

/** `private.normalize_search(value)`: collapsed whitespace, lowercase. */
export function normalizeSearch(value: string | null | undefined): string {
  return pgLower(collapseWhitespace(value))
}

/**
 * Postgres `initcap`: the first letter of every word is upper case and the
 * rest lower case, where a word is a run of letters and digits.
 */
export function initcap(value: string): string {
  let result = ''
  let insideWord = false
  for (const character of value) {
    const alphanumeric = /[\p{L}\p{N}]/u.test(character)
    result += alphanumeric ? (insideWord ? simpleCase(character, character.toLowerCase()) : simpleCase(character, character.toUpperCase())) : character
    insideWord = alphanumeric
  }
  return result
}

/** Replaces whole words only, like the Postgres `\m...\M` word-boundary anchors (word characters are letters, digits, underscore). */
function replaceWord(value: string, word: string, replacement: string): string {
  return value.replace(new RegExp(`(?<![\\p{L}\\p{N}_])${word}(?![\\p{L}\\p{N}_])`, 'gu'), replacement)
}

/** `private.normalize_display(value)`: title case with AP, IB, US and roman numerals restored. */
export function normalizeDisplay(value: string | null | undefined): string {
  let normalized = initcap(collapseWhitespace(value))
  normalized = replaceWord(normalized, 'Ap', 'AP')
  normalized = replaceWord(normalized, 'Ib', 'IB')
  normalized = replaceWord(normalized, 'Us', 'US')
  normalized = replaceWord(normalized, 'Iii', 'III')
  normalized = replaceWord(normalized, 'Ii', 'II')
  normalized = replaceWord(normalized, 'Iv', 'IV')
  return normalized
}

/** Postgres `char_length`: counts characters (code points), not UTF-16 units. */
export function charLength(value: string): number {
  return Array.from(value).length
}

/** `nullif(trim(value), '')`. */
export function blankToNull(value: string | null | undefined): string | null {
  if (value === null || value === undefined) return null
  const trimmed = trimSpaces(value)
  return trimmed === '' ? null : trimmed
}

import { pgLower } from '../../core/normalize'

/**
 * The parts of `pg_trgm`, Postgres `LIKE` and `real` arithmetic the search
 * functions used, reproduced in TypeScript (SQLite has none of them).
 * Behaviour was measured against the original database:
 *  - a word is a run of alphabetic characters and decimal digits
 *    (`\p{Alphabetic}`, `\p{Nd}`): "é", "ü", CJK and Roman numeral letters
 *    count, while "_", "²", combining accents, emoji and no-break spaces
 *    separate words;
 *  - each word is lowercased per character, padded as `"  word "`, and cut
 *    into distinct three-character trigrams;
 *  - `similarity` is `shared / (left + right - shared)` in single precision,
 *    and `a % b` means `similarity(a, b) >= 0.3` (the default threshold).
 */

const WORD = /[\p{Alphabetic}\p{Nd}]+/gu

/** `show_trgm(value)` as a set. */
export function trigrams(value: string): Set<string> {
  const result = new Set<string>()
  for (const match of value.matchAll(WORD)) {
    // One entry per code point: two spaces, the lowercased word, one space.
    const characters = [' ', ' ', ...pgLower(match[0]), ' ']
    for (let index = 0; index + 3 <= characters.length; index += 1) {
      result.add(characters.slice(index, index + 3).join(''))
    }
  }
  return result
}

/** `similarity(left, right)`: a single-precision value from 0 to 1. */
export function similarity(left: string, right: string): number {
  const leftTrigrams = trigrams(left)
  const rightTrigrams = trigrams(right)
  if (leftTrigrams.size === 0 || rightTrigrams.size === 0) return 0
  let shared = 0
  for (const trigram of leftTrigrams) if (rightTrigrams.has(trigram)) shared += 1
  return Math.fround(Math.fround(shared) / Math.fround(leftTrigrams.size + rightTrigrams.size - shared))
}

/** The `pg_trgm.similarity_threshold` default the original database used. */
const SIMILARITY_THRESHOLD = 0.3

/** `left % right`. */
export function similarEnough(left: string, right: string): boolean {
  return similarity(left, right) >= SIMILARITY_THRESHOLD
}

/**
 * `value like '%' || fragment || '%'`. Inside `fragment`, `%` and `_` stay
 * wildcards and a backslash escapes the next character, exactly as in the
 * original query (which did not escape user input).
 */
export function likeContains(value: string, fragment: string): boolean {
  return likeMatch([...value], parseLike([...`%${fragment}%`]))
}

type LikeToken = { kind: 'any' } | { kind: 'one' } | { kind: 'literal'; character: string }

function parseLike(pattern: string[]): LikeToken[] {
  const tokens: LikeToken[] = []
  for (let index = 0; index < pattern.length; index += 1) {
    const character = pattern[index]
    if (character === '\\' && index + 1 < pattern.length) {
      index += 1
      tokens.push({ kind: 'literal', character: pattern[index] })
    } else if (character === '%') {
      if (tokens.at(-1)?.kind !== 'any') tokens.push({ kind: 'any' })
    } else if (character === '_') {
      tokens.push({ kind: 'one' })
    } else {
      tokens.push({ kind: 'literal', character })
    }
  }
  return tokens
}

/** Iterative wildcard matching (no backtracking blow-up on hostile patterns). */
function likeMatch(text: string[], tokens: LikeToken[]): boolean {
  let textIndex = 0
  let tokenIndex = 0
  let starToken = -1
  let starText = 0
  while (textIndex < text.length) {
    const token = tokens[tokenIndex]
    if (token && (token.kind === 'one' || (token.kind === 'literal' && token.character === text[textIndex]))) {
      textIndex += 1
      tokenIndex += 1
    } else if (token?.kind === 'any') {
      starToken = tokenIndex
      starText = textIndex
      tokenIndex += 1
    } else if (starToken >= 0) {
      tokenIndex = starToken + 1
      starText += 1
      textIndex = starText
    } else {
      return false
    }
  }
  while (tokens[tokenIndex]?.kind === 'any') tokenIndex += 1
  return tokenIndex === tokens.length
}

/**
 * A `real` as Postgres printed it: the shortest decimal that reads back as
 * the same single-precision value (`23.333334`, not `23.33333396911621`).
 */
export function realOutput(value: number): number {
  const single = Math.fround(value)
  if (!Number.isFinite(single)) return single
  for (let digits = 1; digits <= 9; digits += 1) {
    const candidate = Number(single.toPrecision(digits))
    if (Math.fround(candidate) === single) return candidate
  }
  return single
}

/** Text ordering of the original database (C collation): by code point. */
export function compareCodePoints(left: string, right: string): number {
  const leftPoints = [...left]
  const rightPoints = [...right]
  const length = Math.min(leftPoints.length, rightPoints.length)
  for (let index = 0; index < length; index += 1) {
    const difference = (leftPoints[index].codePointAt(0) as number) - (rightPoints[index].codePointAt(0) as number)
    if (difference !== 0) return difference
  }
  return leftPoints.length - rightPoints.length
}

import { raise } from '../../core/errors'
import { trimSpaces } from '../../core/normalize'

/**
 * Text semantics of the original Postgres database that the access functions
 * depend on. The database used the `C` collation (code point order) with a
 * Unicode-aware `C.UTF-8` character type.
 */

/** Maps a UTF-16 code unit so that comparing mapped units orders strings by code point. */
function codePointOrderUnit(unit: number): number {
  if (unit < 0xd800) return unit
  return unit >= 0xe000 ? unit - 0x800 : unit + 0x2000
}

/** `ORDER BY text` under the `C` collation: code point order, like SQLite `BINARY`. */
export function compareText(left: string, right: string): number {
  const length = Math.min(left.length, right.length)
  for (let index = 0; index < length; index += 1) {
    const difference = codePointOrderUnit(left.charCodeAt(index)) - codePointOrderUnit(right.charCodeAt(index))
    if (difference !== 0) return difference
  }
  return left.length - right.length
}

/** `split_part(trim(value), ' ', 1)`: the first name shown when the full name is hidden. */
export function firstNamePart(fullName: string): string {
  return trimSpaces(fullName).split(' ')[0]
}

export { pgLower } from '../../core/normalize'

type LikeToken = { kind: 'any' } | { kind: 'one' } | { kind: 'literal'; character: string }

/**
 * A compiled Postgres `LIKE` pattern (case-sensitive; `%` matches any run of
 * characters, `_` exactly one, backslash escapes the next character).
 * Matching is iterative, so patterns with many `%` cannot cause exponential
 * backtracking. A pattern ending in a lone backslash is rejected up front;
 * Postgres raised the same error only once matching reached it, but the
 * access functions always wrap the needle in `%`, so it never ends that way.
 */
export function compileLike(pattern: string): (value: string) => boolean {
  const characters = Array.from(pattern)
  const tokens: LikeToken[] = []
  for (let index = 0; index < characters.length; index += 1) {
    const character = characters[index]
    if (character === '\\') {
      index += 1
      if (index >= characters.length) raise('22025', 'LIKE pattern must not end with escape character')
      tokens.push({ kind: 'literal', character: characters[index] })
    } else if (character === '%') {
      tokens.push({ kind: 'any' })
    } else if (character === '_') {
      tokens.push({ kind: 'one' })
    } else {
      tokens.push({ kind: 'literal', character })
    }
  }
  return (value) => matchLike(Array.from(value), tokens)
}

function matchLike(text: string[], tokens: LikeToken[]): boolean {
  let textIndex = 0
  let tokenIndex = 0
  let starToken = -1
  let starText = 0
  while (textIndex < text.length) {
    const token = tokens[tokenIndex] as LikeToken | undefined
    if (token && (token.kind === 'one' || (token.kind === 'literal' && token.character === text[textIndex]))) {
      textIndex += 1
      tokenIndex += 1
    } else if (token && token.kind === 'any') {
      starToken = tokenIndex
      starText = textIndex
      tokenIndex += 1
    } else if (starToken !== -1) {
      tokenIndex = starToken + 1
      starText += 1
      textIndex = starText
    } else {
      return false
    }
  }
  while (tokenIndex < tokens.length && tokens[tokenIndex].kind === 'any') tokenIndex += 1
  return tokenIndex === tokens.length
}

/** `value like '%' || needle || '%'`, with `needle` interpreted as a LIKE pattern exactly as Postgres did. */
export function containsLike(needle: string): (value: string) => boolean {
  return compileLike(`%${needle}%`)
}

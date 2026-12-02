import { afterAll, beforeAll, describe, expect, test } from 'vitest'
import { compareText, compileLike, firstNamePart, pgLower } from '../../src/domain/access/text'
import { Oracle } from '../support/oracle'

/**
 * The Postgres text semantics the access functions rely on: `LIKE` with
 * wildcards and escapes, `C` collation ordering, `lower()` and `split_part`.
 * Each case is checked against the original database when the oracle runs.
 */

const LIKE_CASES: Array<[string, string]> = [
  ['carl classmates', '%c_rl%'],
  ['carl classmates', '%a%l%'],
  ['carl classmates', '%%'],
  ['carl classmates', '%classmates'],
  ['carl classmates', 'carl%'],
  ['carl classmates', '%carl'],
  ['100% sure', '%0\\%%'],
  ['100 sure', '%0\\%%'],
  ['under_score', '%r\\_s%'],
  ['underxscore', '%r\\_s%'],
  ['back\\slash', '%k\\\\s%'],
  ['émile', '%_mile%'],
  ['😀x', '_x'],
  ['', '%'],
  ['', '_'],
  ['aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaab', '%a%a%a%a%a%a%a%a%a%a%a%a%c%'],
  ['abc', 'ABC'],
  ['abc', '%b'],
  ['ab', 'a_%'],
  ['a', 'a_%'],
]

const ORDER_CASES = ['b', 'B', 'a', 'Z', '_x', ' a', 'é', 'e', 'Émile', 'Emile', '😀', '￿', 'Ab', 'A', 'ab', 'a b']

const LOWER_CASES = ['İSTANBUL', 'ΟΔΟΣ', 'ǅ', 'ẞ', 'ÉMILE', 'Ömer', "O'NEIL", 'MARY-JANE']

const NAME_CASES = ['Ada Lovelace', 'Ada', '  Ada  Lovelace ', 'Mary-Jane Watson', 'Zephyra Van Der Berg']

const oracleEnabled = process.env.ORACLE !== '0'

describe('access text semantics', () => {
  let oracle: Oracle | null = null
  beforeAll(async () => {
    if (oracleEnabled) oracle = await Oracle.open()
  }, 60_000)
  afterAll(async () => {
    await oracle?.close()
  })

  test('LIKE patterns match exactly as Postgres', async () => {
    const port = LIKE_CASES.map(([value, pattern]) => compileLike(pattern)(value))
    expect(port.slice(0, 6)).toEqual([true, true, true, true, true, false])
    if (!oracle) return
    const original: boolean[] = []
    for (const [value, pattern] of LIKE_CASES) {
      const [row] = await oracle.sql<{ matches: boolean }>('select $1::text like $2::text as matches', [value, pattern])
      original.push(row.matches)
    }
    expect(port).toEqual(original)
  })

  test('a LIKE pattern ending in an escape is an error', async () => {
    expect(() => compileLike('abc\\')).toThrowError('LIKE pattern must not end with escape character')
    if (!oracle) return
    await expect(oracle.sql(`select 'abcd' like 'abc\\'`)).rejects.toMatchObject({ code: '22025' })
  })

  test('text orders by code point, as the C collation', async () => {
    const port = [...ORDER_CASES].sort(compareText)
    expect(port.indexOf(' a')).toBe(0)
    if (!oracle) return
    const rows = await oracle.sql<{ value: string }>('select value from unnest($1::text[]) value order by value', [ORDER_CASES])
    expect(port).toEqual(rows.map((row) => row.value))
  })

  test('lower() and split_part() match Postgres', async () => {
    const port = LOWER_CASES.map(pgLower)
    const firstNames = NAME_CASES.map(firstNamePart)
    expect(firstNames[2]).toBe('Ada')
    if (!oracle) return
    const lowered = await oracle.sql<{ value: string }>('select lower(value) as value from unnest($1::text[]) with ordinality t(value, n) order by n', [LOWER_CASES])
    expect(port).toEqual(lowered.map((row) => row.value))
    const parts = await oracle.sql<{ value: string }>(`select split_part(trim(value), ' ', 1) as value from unnest($1::text[]) with ordinality t(value, n) order by n`, [NAME_CASES])
    expect(firstNames).toEqual(parts.map((row) => row.value))
  })
})

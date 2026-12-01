import { describe, expect, test } from 'vitest'
import { ilike, jsonbSize, leftChars, numericText, pgLower } from '../../src/domain/issues/jsonb'
import { Oracle } from '../support/oracle'

/**
 * The issue store bounds reports with `pg_column_size(jsonb)` and prints
 * numbers with `numeric_out`. These checks compare the TypeScript model of
 * both with the original Postgres on generated values.
 */

const oracleEnabled = process.env.ORACLE !== '0'

/** A small deterministic generator (mulberry32). */
function generator(seed: number): () => number {
  let state = seed
  return () => {
    state = (state + 0x6d2b79f5) | 0
    let value = Math.imul(state ^ (state >>> 15), 1 | state)
    value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296
  }
}

const NUMBERS = [
  0, -0, 1, -1, 7, 10, 9999, 10000, 10001, 123456789, 1.5, -2.25, 0.1, 0.0001, 0.00001, 1e-7, 1.5e-7, 123.456,
  1e21, 1.5e21, 2 ** 53, 1732612345678, 1732612345678.5, 5e-324, 1.7976931348623157e308, 1e100, 1e-100, 1e-250, 1e252, 1e260, 3.14159e-60,
]
const STRINGS = ['', 'a', 'ab', 'abc', 'abcd', 'é', '😀', 'line\nbreak', 'x'.repeat(130), 'ü'.repeat(70), 'tab\tstop']

function randomValue(next: () => number, depth: number): unknown {
  const pick = next()
  if (depth > 3 || pick < 0.45) {
    const kind = Math.floor(next() * 5)
    if (kind === 0) return NUMBERS[Math.floor(next() * NUMBERS.length)]
    if (kind === 1) return STRINGS[Math.floor(next() * STRINGS.length)]
    if (kind === 2) return next() < 0.5
    if (kind === 3) return null
    return Math.round((next() - 0.5) * 10 ** Math.floor(next() * 12)) / 10 ** Math.floor(next() * 5)
  }
  const length = Math.floor(next() * 6)
  if (pick < 0.7) return Array.from({ length }, () => randomValue(next, depth + 1))
  const object: Record<string, unknown> = {}
  for (let index = 0; index < length; index += 1) {
    object[STRINGS[Math.floor(next() * STRINGS.length)] + String(Math.floor(next() * 3))] = randomValue(next, depth + 1)
  }
  return object
}

describe.skipIf(!oracleEnabled)('jsonb model matches Postgres', () => {
  test('pg_column_size and numeric text', async () => {
    const oracle = await Oracle.open()
    try {
      const next = generator(20261126)
      const values: unknown[] = [...NUMBERS, ...STRINGS, true, null, [], {}, { a: 1 }, [1.5, 'x', true, { b: [null] }]]
      for (let index = 0; index < 400; index += 1) values.push(randomValue(next, 0))
      const rows = await oracle.sql<{ size: number; text: string | null }>(
        `select pg_column_size(v::jsonb) as size, (v::jsonb) #>> '{}' as text
         from unnest($1::text[]) with ordinality as u(v, i) order by i`,
        [values.map((value) => JSON.stringify(value))],
      )
      const mismatches = values.flatMap((value, index) => {
        const expected = rows[index].size
        return jsonbSize(value) === expected ? [] : [{ value: JSON.stringify(value), expected, actual: jsonbSize(value) }]
      })
      expect(mismatches).toEqual([])
      const numberMismatches = NUMBERS.flatMap((value, index) => (numericText(value) === rows[index].text ? [] : [{ value, expected: rows[index].text, actual: numericText(value) }]))
      expect(numberMismatches).toEqual([])
    } finally {
      await oracle.close()
    }
  }, 120_000)

  test('lower, left and ILIKE', async () => {
    const oracle = await Oracle.open()
    try {
      const samples = ['ÄBC', 'KK', 'İstanbul', 'ΣΑΣ', 'ẞtraße', 'Ǆ', 'ﬀ', 'Ⅻ', 'ǅx']
      const lowered = await oracle.sql<{ value: string }>(`select lower(v) as value from unnest($1::text[]) with ordinality as u(v, i) order by i`, [samples])
      expect(samples.map(pgLower)).toEqual(lowered.map((row) => row.value))

      const cases: [string, string][] = [
        ['TypeError: Cannot read', '%typeerror%'], ['ÄBC', '%äb%'], ['abc', '%a_c%'], ['a_c', '%a\\_c%'], ['abc', '%a\\_c%'],
        ['100%', '%0\\%%'], ['1000', '%0\\%%'], ['line\nbreak', '%e_b%'], ['K', '%K%'], ['😀x', '%_x%'], ['a.c', '%a.c%'], ['abc', '%a.c%'],
      ]
      const matched = await oracle.sql<{ value: boolean }>(
        `select v ilike p as value from unnest($1::text[], $2::text[]) with ordinality as u(v, p, i) order by i`,
        [cases.map((item) => item[0]), cases.map((item) => item[1])],
      )
      expect(cases.map(([value, pattern]) => ilike(value, pattern))).toEqual(matched.map((row) => row.value))

      const left = await oracle.sql<{ value: string }>(`select left($1, 3) as value`, ['a😀bc'])
      expect(leftChars('a😀bc', 3)).toBe(left[0].value)
    } finally {
      await oracle.close()
    }
  }, 120_000)
})

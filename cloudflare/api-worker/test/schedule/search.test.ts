import { describe, expect, test } from 'vitest'
import { compareCodePoints, likeContains, realOutput, similarity, trigrams } from '../../src/domain/schedule/trigram'
import { scenario, type ScenarioBackend, type TestUser } from '../support/scenario'
import { section, slots } from './fixtures'

interface SearchRow {
  class_id: string
  course_name: string
  teacher_last_name: string
  course_term_policy: string
  default_academic_term: string
  is_double_period: boolean
  meeting_slots: { day_type: string; period_number: number }[]
  score: number
}

function search(query: unknown, dayType: unknown = null, period: unknown = null, limit?: unknown, term?: unknown) {
  const args: Record<string, unknown> = { p_query: query, p_day_type: dayType, p_period_number: period }
  if (limit !== undefined) args.p_limit = limit
  if (term !== undefined) args.p_academic_term = term
  return args
}

/** Sections spread over two organizers (section creation is rate limited per account). */
async function catalogue(backend: ScenarioBackend): Promise<Record<string, string>> {
  const first = await backend.user()
  const second = await backend.user()
  const create = (organizer: TestUser, course: string, teacher: string, term: 'full_year' | 'semester_1' | 'semester_2', codes: string[]) =>
    section(backend, organizer, { course, teacher, term, slots: slots(...codes) })
  return {
    cross: await create(first, 'academic biology', 'Example', 'full_year', ['A1', 'B2']),
    patel: await create(first, 'academic chemistry', 'Patel', 'full_year', ['A4', 'B4']),
    kim: await create(first, 'academic physics', 'Kim', 'full_year', ['A7']),
    perez: await create(first, 'academic physics', 'Pérez', 'full_year', ['B8']),
    oneil: await create(first, 'creative writing', "O'Neil", 'semester_1', ['A3']),
    oakes: await create(first, 'creative writing', 'Oakes', 'semester_2', ['A3']),
    dubois: await create(second, 'creative writing', 'dubois', 'semester_1', ['B3']),
    diaz: await create(second, 'creative writing', 'Diaz', 'semester_2', ['B3']),
    gym: await create(second, 'gym', 'Coach', 'full_year', ['A5']),
    lunch: await create(second, 'lunch - nash', 'N/A', 'semester_1', ['A6', 'B6']),
    double: await create(second, 'academic chemistry', 'Lab', 'full_year', ['A8', 'A9', 'B8', 'B9']),
  }
}

// Ported from class_search.test.sql and reporting_and_class_admin.test.sql (search assertions).
scenario('search_classes filters, ranks and limits active sections', async (backend) => {
  const ids = await catalogue(backend)
  const student = await backend.user()
  const me = backend.as(student)
  const run = (args: Record<string, unknown>) => me.rpc<SearchRow[]>('search_classes', args)
  const idsOf = (rows: SearchRow[]) => rows.map((row) => row.class_id)

  const everything = await run(search(''))
  expect(everything).toHaveLength(11)
  // Equal scores order by course name, then teacher, by code point ("Diaz" before "dubois", "O'Neil" before "Oakes").
  expect(everything.filter((row) => row.course_name === 'Creative Writing').map((row) => row.teacher_last_name))
    .toEqual(['Diaz', "O'Neil", 'Oakes', 'dubois'])
  expect(everything.find((row) => row.class_id === ids.double)).toMatchObject({ is_double_period: true, score: 10 })
  expect(await me.rpc('search_classes', {})).toEqual(everything)
  expect(idsOf(await run(search('', null, null, 1000)))).toEqual(idsOf(everything))

  expect(idsOf(await run(search('chem')))).toContain(ids.patel)
  expect(idsOf(await run(search('patel')))).toEqual([ids.patel])
  await run(search('  PATEL  '))
  await run(search('chemestry'))
  // The exact course name earns 30 points on top of the similarity.
  expect((await run(search('academic chemistry')))[0].score).toBe(70)
  await run(search('perez'))
  await run(search('pérez'))
  await run(search('acad'))
  await run(search('ap physics 1'))
  // LIKE wildcards in the query are not escaped.
  expect(idsOf(await run(search('a_ademic chem')))).toContain(ids.patel)
  await run(search('%'))
  await run(search('chem%stry'))
  await run(search('\\'))
  await run(search('o\'neil'))
  // Only the first 100 characters are searched.
  await run(search(`chem${' '.repeat(96)}zzzz`))
  expect(await run(search('not a real class or teacher'))).toEqual([])

  expect(idsOf(await run(search('', 'A')))).toContain(ids.kim)
  expect(idsOf(await run(search('', null, 7)))).toContain(ids.kim)
  expect(idsOf(await run(search('', 'A', 7)))).toContain(ids.kim)
  expect(idsOf(await run(search('', 'A', 2)))).not.toContain(ids.cross)
  // Gym students choose their own day: a B-day search for its period finds the A-day section.
  expect(idsOf(await run(search('', 'B', 5)))).toContain(ids.gym)
  expect(idsOf(await run(search('', 'B', 6)))).toContain(ids.lunch)
  // An exact day/period match adds 50.
  expect((await run(search('chem', 'A', 4)))[0]).toMatchObject({ class_id: ids.patel })
  await run(search('', 'B', 3))
  await run(search('', null, 9))

  const spring = idsOf(await run(search('', null, null, 20, 'semester_2')))
  expect(spring).toContain(ids.oakes)
  expect(spring).not.toContain(ids.oneil)
  expect(spring).toContain(ids.lunch)
  await run(search('', null, null, 20, 'full_year'))

  expect(await run(search('', null, null, 1))).toHaveLength(1)
  expect(await run(search('', null, null, 0))).toHaveLength(1)
  expect(await run(search('', null, null, -5))).toHaveLength(1)
  expect(await run(search('', null, null, 5000))).toHaveLength(11)
  expect(await run(search('', null, null, null))).toHaveLength(11)
  expect(await run(search(null))).toHaveLength(11)
})

scenario('only active sections with slots are searchable, by signed-in students', async (backend) => {
  const ids = await catalogue(backend)
  const student = await backend.user()
  const suspended = await backend.user({ suspended: 'Spam' })
  // Archive one section and disable one course (fixture changes; the oracle's triggers log them, so events are not compared).
  await backend.sql({
    pg: `update public.classes set status = 'archived' where id = $1`,
    sqlite: `update classes set status = 'archived' where id = ?`,
  }, [ids.kim])
  await backend.sql({
    pg: `update public.course_names set status = 'disabled' where normalized_name = 'gym'`,
    sqlite: `update course_names set status = 'disabled' where normalized_name = 'gym'`,
  })
  const rows = await backend.as(student).rpc<SearchRow[]>('search_classes', search(''))
  expect(rows.map((row) => row.class_id)).not.toContain(ids.kim)
  expect(rows.map((row) => row.class_id)).not.toContain(ids.gym)
  expect(rows).toHaveLength(9)

  expect(await backend.as(suspended).rpcError('search_classes', search(''))).toEqual({ code: '42501', message: 'active_account_required' })
  expect((await backend.anon.rpcError('search_classes', search(''))).code).toBe('42501')
  expect((await backend.service.rpcError('search_classes', search(''))).code).toBe('42501')
  expect(await backend.as(student).rpcError('search_classes', search('', 'C'))).toMatchObject({ code: '22P02' })
  expect(await backend.as(student).rpcError('search_classes', search('', null, 40000))).toMatchObject({ code: '22003' })
  expect(await backend.as(student).rpcError('search_classes', search('', null, null, 20, 'winter'))).toMatchObject({ code: '22P02' })
})

scenario('guest_search_classes is the same search for signed-out visitors', async (backend) => {
  const ids = await catalogue(backend)
  const student = await backend.user()
  const guest = backend.anon
  const all = await guest.rpc<SearchRow[]>('guest_search_classes', {})
  expect(all).toHaveLength(11)
  expect(await guest.rpc('guest_search_classes', search(''))).toEqual(all)
  expect((await guest.rpc<SearchRow[]>('guest_search_classes', search('patel'))).map((row) => row.class_id)).toEqual([ids.patel])
  await guest.rpc('guest_search_classes', search('chem', 'A', 4))
  await guest.rpc('guest_search_classes', search('', 'B', 5, 3))
  await guest.rpc('guest_search_classes', search('', null, null, null, 'semester_1'))
  expect(await guest.rpc('guest_search_classes', search('', null, null, 0))).toHaveLength(1)
  // The member search returns the same rows for the same filters.
  expect(await backend.as(student).rpc('search_classes', search('chem', 'A', 4))).toEqual(await guest.rpc('guest_search_classes', search('chem', 'A', 4)))
  expect((await backend.as(student).rpcError('guest_search_classes', search(''))).code).toBe('42501')
})

describe('pg_trgm and LIKE helpers', () => {
  // Expected values were measured against the original database (PGlite with pg_trgm).
  test('trigrams split words on non-alphanumeric characters', () => {
    expect([...trigrams('algebra 2')].sort()).toEqual(['  2', '  a', ' 2 ', ' al', 'alg', 'bra', 'ebr', 'geb', 'lge', 'ra '])
    expect([...trigrams('ab_cd')].sort()).toEqual(['  a', '  c', ' ab', ' cd', 'ab ', 'cd '])
    expect(trigrams('a b')).toEqual(trigrams('a b'))
    expect(trigrams('a²b')).toEqual(trigrams('a b'))
    expect(trigrams('aéb').size).toBe(5)
    expect(trigrams('aⅧb').size).toBe(4)
  })

  test('similarity matches pg_trgm', () => {
    expect(similarity('algebra 2', 'alg')).toBe(Math.fround(0.27272728))
    expect(similarity('ap calculus', 'calc')).toBe(Math.fround(0.30769232))
    expect(similarity('café', 'cafe')).toBe(Math.fround(0.42857143))
    expect(similarity('über ök', 'uber')).toBe(Math.fround(0.18181819))
    expect(similarity('日本語', '日本')).toBe(Math.fround(0.4))
    expect(similarity('ΣΑΣ', 'σας')).toBe(Math.fround(0.33333334))
    expect(similarity('İx', 'ix')).toBe(1)
    expect(similarity('abc', '')).toBe(0)
    expect(similarity('mr. o\'neil', 'oneil')).toBe(Math.fround(0.33333334))
  })

  test('scores print as Postgres real values', () => {
    // `(similarity * 40 + 30)::real`, summed in double precision as Postgres did.
    expect(realOutput(Math.fround(Math.fround(0.27272728) * 40 + 30))).toBe(40.909092)
    expect(realOutput(Math.fround(Math.fround(0.33333334) * 40 + 30))).toBe(43.333332)
    expect(realOutput(Math.fround(Math.fround(0.42857143) * 40 + 30))).toBe(47.142857)
    expect(realOutput(70)).toBe(70)
  })

  test('LIKE keeps wildcards and escapes', () => {
    expect(likeContains('academic chemistry', 'a_ademic')).toBe(true)
    expect(likeContains('academic chemistry', 'chem%try')).toBe(true)
    expect(likeContains('100% cotton', '100\\%')).toBe(true)
    expect(likeContains('100 cotton', '100\\%')).toBe(false)
    // A trailing backslash escapes the closing wildcard: only a literal % matches.
    expect(likeContains('a\\b', '\\')).toBe(false)
    expect(likeContains('50%', '\\')).toBe(true)
    expect(likeContains('abc', 'abd')).toBe(false)
  })

  test('text order is by code point', () => {
    expect(['de Smet', 'Diaz', 'Oakes', "O'Neil", '\u{1F600}', '�'].sort(compareCodePoints))
      .toEqual(['Diaz', "O'Neil", 'Oakes', 'de Smet', '�', '\u{1F600}'])
  })
})

import { expect } from 'vitest'
import { scenario } from '../support/scenario'
import { createCourse, type SearchRow } from './fixtures'

function search(query: unknown, limit?: unknown): Record<string, unknown> {
  const args: Record<string, unknown> = { p_query: query }
  if (limit !== undefined) args.p_limit = limit
  return args
}

// Ported from course_catalog_and_deletion.test.sql, course_name_aliases.test.sql and
// campus_special_courses_and_guest_import.test.sql (search assertions).
scenario('course-name search matches names and aliases, ignoring case and spacing', async (backend) => {
  const admin = await backend.user({ admin: true })
  const student = await backend.user()
  const me = backend.as(student)
  const run = (args: Record<string, unknown>) => me.rpc<SearchRow[]>('search_course_names', args)
  const guest = (args: Record<string, unknown>) => backend.anon.rpc<SearchRow[]>('guest_search_course_names', args)

  const regression = await createCourse(backend, admin, '  Course   Catalog Regression ')
  const ids = (rows: SearchRow[]) => rows.map((row) => row.course_name_id)
  expect(ids(await run(search('CATALOG reg', 20)))).toContain(regression)
  expect(ids(await run(search('course   catalog', 20)))).toContain(regression)

  // An exact match scores 40 (similarity 1) + 50 (exact) + 20 (prefix) when signed in, 90 for guests.
  const exact = { course_name_id: regression, course_name: 'Course Catalog Regression', course_term_policy: 'full_year' }
  expect((await run(search('Course Catalog Regression')))[0]).toEqual({ ...exact, score: 110 })
  expect((await guest(search('course catalog regression')))[0]).toEqual({ ...exact, score: 90 })

  // An alias resolves to the canonical course; the course is listed once, under its best spelling.
  await backend.as(admin).rpc('admin_add_course_name_alias', { p_course_name_id: regression, p_alias: 'Alternate Canonical Name', p_reason: 'Alias search' })
  const viaAlias = await run(search('Alternate Canonical Name', 5))
  expect(viaAlias[0]).toEqual({ ...exact, score: 110 })
  expect(ids(viaAlias).filter((id) => id === regression)).toHaveLength(1)
  expect((await guest(search('Alternate Canonical Name', 5)))[0]).toEqual({ ...exact, score: 90 })
  await run(search('alternate regression'))

  // Case folding follows the database, beyond ASCII.
  const ecole = await createCourse(backend, admin, 'École Française Avancée')
  expect(ids(await run(search('ÉCOLE FRANÇAISE')))).toContain(ecole)
  expect(ids(await guest(search('école')))).toContain(ecole)

  // campus_special_courses_and_guest_import.test.sql: the disabled generic Lunch is never offered.
  const lunch = await guest(search('Lunch', 20))
  expect(lunch.filter((row) => row.course_name.startsWith('Lunch - '))).toHaveLength(2)
  expect(lunch.filter((row) => row.course_name === 'Lunch')).toHaveLength(0)
  await backend.as(admin).rpc('admin_set_course_name_enabled', { p_course_name_id: regression, p_enabled: false, p_reason: 'Hide from search' })
  expect(ids(await run(search('Course Catalog Regression')))).not.toContain(regression)
  expect(ids(await run(search('Alternate Canonical Name')))).not.toContain(regression)
})

scenario('course-name search limits, defaults and LIKE characters', async (backend) => {
  const student = await backend.user()
  const me = backend.as(student)
  const run = (args: Record<string, unknown>) => me.rpc<SearchRow[]>('search_course_names', args)
  const guest = (args: Record<string, unknown>) => backend.anon.rpc<SearchRow[]>('guest_search_course_names', args)

  // An empty query lists active courses by name: 10 points, plus 20 for the (empty) prefix when signed in.
  const everything = await run(search(''))
  expect(everything).toHaveLength(20)
  expect(new Set(everything.map((row) => row.score))).toEqual(new Set([30]))
  expect(await run({})).toEqual(everything)
  expect(await run(search(null, null))).toEqual(everything)
  const guestEverything = await guest({})
  expect(guestEverything.map((row) => row.course_name)).toEqual(everything.map((row) => row.course_name))
  expect(new Set(guestEverything.map((row) => row.score))).toEqual(new Set([10]))

  // The limit is clamped to 1..50.
  expect(await run(search('', 0))).toHaveLength(1)
  expect(await run(search('', -7))).toHaveLength(1)
  expect(await run(search('', 1000))).toHaveLength(50)
  expect(await guest(search('', 51))).toHaveLength(50)

  // User input is not escaped: % and _ stay wildcards, a backslash escapes the next character.
  const percent = await run(search('%', 50))
  expect(percent).toHaveLength(50)
  expect(new Set(percent.map((row) => row.score))).toEqual(new Set([20]))
  expect(new Set((await guest(search('%', 50))).map((row) => row.score))).toEqual(new Set([0]))
  await run(search('ap_physics'))
  await run(search('ap\\'))
  await run(search('ap\\%'))
  await guest(search('_'))

  // Only the first 100 characters are searched; ranking ties break by name.
  await run(search(`Academic Physics${' x'.repeat(60)}`))
  await run(search('spanish'))
  await guest(search('spanish 2'))
  await run(search('physcs'))
  expect((await me.rpcError('search_course_names', search('Physics', 'many'))).code).toBe('22P02')
})

scenario('course-name search is for active accounts; guest search for signed-out visitors', async (backend) => {
  const student = await backend.user()
  const suspended = await backend.user({ suspended: 'Fixture' })
  expect(await backend.as(suspended).rpcError('search_course_names', search('physics'))).toEqual({ code: '42501', message: 'active_account_required' })
  expect((await backend.anon.rpcError('search_course_names', search('physics'))).code).toBe('42501')
  expect((await backend.service.rpcError('search_course_names', search('physics'))).code).toBe('42501')
  // The original granted the guest search to anon and service_role, not to signed-in users.
  expect((await backend.as(student).rpcError('guest_search_course_names', search('physics'))).code).toBe('42501')
  // The service key here is the Schedule Engine worker's, which never searched courses, so the port is deliberately narrower.
  if (backend.kind === 'port') {
    expect((await backend.service.rpcError('guest_search_course_names', search('physics'), { compare: false })).code).toBe('42501')
  }
})

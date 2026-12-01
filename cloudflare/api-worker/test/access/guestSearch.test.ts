import { expect } from 'vitest'
import { scenario } from '../support/scenario'
import { setDeleted, setSuspended } from './fixtures'

/**
 * Signed-out first-name lookup. Ported from the guest search parts of
 * supabase/tests/database/guest_homepage_and_grade.test.sql: only eligible
 * school-visible profiles, exact first names, first name and last initial.
 */

interface GuestRow {
  first_name: string
  last_initial: string
  display_name: string
}

scenario('guests find only eligible school-visible students by exact first name', async (backend) => {
  await backend.user({ name: 'Zephyra Paxton', privacy: 'school' })
  await backend.user({ name: 'Zephyra Quill', privacy: 'classmates' })
  await backend.user({ name: 'Zephyra Ostrander', privacy: 'private' })
  const suspended = await backend.user({ name: 'Zephyra Rowe', privacy: 'school' })
  const deleted = await backend.user({ name: 'Zephyra Deleted', privacy: 'school' })
  await backend.user({ name: 'Zephyra Newcomer', privacy: 'school', onboarded: false })
  await backend.user({ name: 'Zephyra Nograde', privacy: 'school', grade: null })
  await backend.user({ name: 'Zephyra Van Der Berg', privacy: 'school' })
  await backend.user({ name: 'Zephyra', privacy: 'school' })
  await setSuspended(backend, suspended, true)
  await setDeleted(backend, deleted)

  const found = await backend.anon.rpc<GuestRow[]>('guest_search_students', { p_first_name: 'Zephyra', p_limit: 20 })
  // Ordered by account id; the last initial comes from the last word.
  expect(found).toEqual([
    { first_name: 'Zephyra', last_initial: 'P', display_name: 'Zephyra P.' },
    { first_name: 'Zephyra', last_initial: 'B', display_name: 'Zephyra B.' },
    { first_name: 'Zephyra', last_initial: '', display_name: 'Zephyra' },
  ])
  // No stable identifier or full last name is returned.
  expect(Object.keys(found[0]).sort()).toEqual(['display_name', 'first_name', 'last_initial'])

  // Matching is exact on the whole first name, ignoring case and surrounding spaces.
  expect(await backend.anon.rpc('guest_search_students', { p_first_name: 'Zeph', p_limit: 20 })).toEqual([])
  expect(await backend.anon.rpc<GuestRow[]>('guest_search_students', { p_first_name: '  zEPHYRA ' })).toHaveLength(3)
  // The limit defaults to 12 and is clamped to 1..20.
  expect(await backend.anon.rpc<GuestRow[]>('guest_search_students', { p_first_name: 'Zephyra', p_limit: 0 })).toHaveLength(1)
  expect(await backend.anon.rpc<GuestRow[]>('guest_search_students', { p_first_name: 'Zephyra', p_limit: -5 })).toHaveLength(1)
  expect(await backend.anon.rpc<GuestRow[]>('guest_search_students', { p_first_name: 'Zephyra', p_limit: null })).toHaveLength(3)
  expect(await backend.anon.rpc<GuestRow[]>('guest_search_students', { p_first_name: 'Zephyra', p_limit: 2 })).toHaveLength(2)
})

scenario('guest search input is bounded and validated', async (backend) => {
  await backend.user({ name: 'Mary-Jane Watson', privacy: 'school' })
  await backend.user({ name: "O'Neil Brooks", privacy: 'school' })
  await backend.user({ name: 'Émile Zola', privacy: 'school' })
  await backend.user({ name: 'Ömer Şahin', privacy: 'school' })

  expect(await backend.anon.rpc('guest_search_students', { p_first_name: 'mary-jane' })).toEqual([{ first_name: 'Mary-Jane', last_initial: 'W', display_name: 'Mary-Jane W.' }])
  expect(await backend.anon.rpc('guest_search_students', { p_first_name: "o'neil" })).toEqual([{ first_name: "O'Neil", last_initial: 'B', display_name: "O'Neil B." }])
  expect(await backend.anon.rpc('guest_search_students', { p_first_name: 'ÉMILE' })).toEqual([{ first_name: 'Émile', last_initial: 'Z', display_name: 'Émile Z.' }])
  expect(await backend.anon.rpc('guest_search_students', { p_first_name: 'ömer' })).toEqual([{ first_name: 'Ömer', last_initial: 'Ş', display_name: 'Ömer Ş.' }])

  for (const query of ['Z%', 'Z_phyra', 'Mary Jane', 'R2D2', 'Ann ', 'Bob;']) {
    expect(await backend.anon.rpcError('guest_search_students', { p_first_name: query })).toMatchObject({ code: '22023', message: 'guest_first_name_query_invalid' })
  }
  for (const query of [null, '', ' ', 'A', '  B  ', 'x'.repeat(41)]) {
    expect(await backend.anon.rpcError('guest_search_students', { p_first_name: query })).toMatchObject({ code: '22023', message: 'guest_first_name_query_length' })
  }
  expect(await backend.anon.rpc('guest_search_students', { p_first_name: 'x'.repeat(40) })).toEqual([])
  expect((await backend.anon.rpcError('guest_search_students', {})).code).toBe('PGRST202')
  expect((await backend.anon.rpcError('guest_search_students', { p_first_name: 'Emile', p_limit: 'many' })).code).toBe('22P02')
})

scenario('guest search is for signed-out visitors only', async (backend) => {
  const student = await backend.user({ name: 'Zephyra Paxton', privacy: 'school' })
  // The original granted it to anon and service_role, not to signed-in users.
  expect((await backend.as(student).rpcError('guest_search_students', { p_first_name: 'Zephyra' })).code).toBe('42501')
  // The original also granted it to service_role (its own Edge Functions). Here the service key is the
  // Schedule Engine worker's, which has no use for it, so the port is deliberately narrower.
  if (backend.kind === 'port') {
    expect((await backend.service.rpcError('guest_search_students', { p_first_name: 'Zephyra' }, { compare: false })).code).toBe('42501')
  }
})

scenario('the last initial follows the database whitespace rules, not JavaScript ones', async (backend) => {
  // A no-break space is not whitespace to the database: "Mary\u00a0Kate" is one word.
  await backend.user({ name: 'Quillon Mary\u00a0Kate', privacy: 'school' })
  // ... so a first name glued to the rest with one is not found by its visible first part.
  await backend.user({ name: 'Quillon\u00a0Hidden Surname', privacy: 'school' })
  await backend.user({ name: 'Quillon De\u2007La Cruz', privacy: 'school' })

  const found = await backend.anon.rpc<GuestRow[]>('guest_search_students', { p_first_name: 'Quillon' })
  expect(found).toEqual([
    { first_name: 'Quillon', last_initial: 'M', display_name: 'Quillon M.' },
    { first_name: 'Quillon', last_initial: 'C', display_name: 'Quillon C.' },
  ])
})

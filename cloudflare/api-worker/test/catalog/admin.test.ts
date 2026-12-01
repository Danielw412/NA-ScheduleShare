import { expect } from 'vitest'
import { AUDIT_LOG } from '../admin/helpers'
import { HISTORY, schedule, section, sections, slots } from '../schedule/fixtures'
import { scenario } from '../support/scenario'
import { ALIASES, COURSES, createCourse, EVENTS, NOBODY } from './fixtures'

interface ListedCourse {
  course_name_id: string
  course_name: string
  status: string
  source: string
  section_count: number
  active_section_count: number
  alias_count: number
  aliases: { id: string; alias: string; source: string; learned_count: number }[]
}

const COURSE_TOOLS: Record<string, Record<string, unknown>> = {
  admin_create_course_name: { p_name: 'Unauthorized Course', p_reason: 'Unauthorized attempt' },
  admin_rename_course_name: { p_course_name_id: NOBODY, p_name: 'Renamed', p_reason: 'Unauthorized attempt' },
  admin_set_course_name_enabled: { p_course_name_id: NOBODY, p_enabled: false, p_reason: 'Unauthorized attempt' },
  admin_merge_course_names: { p_canonical_course_name_id: NOBODY, p_duplicate_course_name_id: NOBODY, p_reason: 'Unauthorized attempt' },
  admin_add_course_name_alias: { p_course_name_id: NOBODY, p_alias: 'Unauthorized Alias', p_reason: 'Unauthorized attempt' },
  admin_delete_course_name_alias: { p_alias_id: NOBODY, p_reason: 'Unauthorized attempt' },
  admin_list_course_names: {},
}

// course_catalog_and_deletion.test.sql: regular users cannot use course-name administration RPCs.
scenario('only active administrators can use the catalogue tools', async (backend) => {
  const student = await backend.user()
  const suspendedAdmin = await backend.user({ admin: true, suspended: 'Fixture' })
  for (const [name, args] of Object.entries(COURSE_TOOLS)) {
    for (const caller of [student, suspendedAdmin]) {
      expect(await backend.as(caller).rpcError(name, args)).toEqual({ code: '42501', message: 'administrator_access_required' })
    }
    expect((await backend.anon.rpcError(name, args)).code).toBe('42501')
    expect((await backend.service.rpcError(name, args)).code).toBe('42501')
  }
  await backend.inspect('no audit rows', AUDIT_LOG)
})

scenario('administrators create, rename, disable and enable course names', async (backend) => {
  const admin = await backend.user({ admin: true })
  const me = backend.as(admin)
  const create = (name: unknown, reason: unknown = 'New elective') => ({ p_name: name, p_reason: reason })

  for (const name of ['A', null, '   ', 'x'.repeat(121)]) {
    expect(await me.rpcError('admin_create_course_name', create(name))).toEqual({ code: '23514', message: 'invalid_course_name' })
  }
  for (const reason of [null, '', 'ab', '  ab  ']) {
    expect(await me.rpcError('admin_create_course_name', create('Applied Robotics', reason))).toEqual({ code: '23514', message: 'course_name_reason_required' })
  }
  const robotics = await me.rpc<string>('admin_create_course_name', create('  Applied   Robotics '))
  expect((await me.rpcError('admin_create_course_name', create('APPLIED robotics'))).code).toBe('23505')
  const marine = await me.rpc<string>('admin_create_course_name', create('Marine Biology', '   Ocean electives   '))
  await me.rpc('admin_add_course_name_alias', { p_course_name_id: marine, p_alias: 'Ocean Science', p_reason: 'Old catalogue name' })
  // A new course may not take another course's alias.
  expect((await me.rpcError('admin_create_course_name', create('ocean science'))).code).toBe('23505')

  const rename = (id: unknown, name: unknown, reason: unknown = 'Catalogue cleanup') => ({ p_course_name_id: id, p_name: name, p_reason: reason })
  expect(await me.rpcError('admin_rename_course_name', rename(NOBODY, 'Robotics', 'ab'))).toEqual({ code: '23514', message: 'course_name_reason_required' })
  expect(await me.rpcError('admin_rename_course_name', rename(NOBODY, 'Robotics'))).toEqual({ code: 'P0002', message: 'course_name_not_found' })
  expect(await me.rpcError('admin_rename_course_name', rename(null, 'Robotics'))).toEqual({ code: 'P0002', message: 'course_name_not_found' })
  expect(await me.rpcError('admin_rename_course_name', rename(robotics, 'R'))).toEqual({ code: '23514', message: 'invalid_course_name' })
  expect(await me.rpcError('admin_rename_course_name', rename(robotics, null))).toEqual({ code: '23514', message: 'invalid_course_name' })
  expect((await me.rpcError('admin_rename_course_name', rename(robotics, 'marine  BIOLOGY'))).code).toBe('23505')
  expect((await me.rpcError('admin_rename_course_name', rename(robotics, 'Ocean Science'))).code).toBe('23505')

  // course_name_aliases.test.sql: renaming keeps the previous name as an alias.
  expect(await me.rpc('admin_rename_course_name', rename(robotics, ' Robotics   Engineering '))).toBeNull()
  // A course may be renamed back to one of its own aliases.
  expect(await me.rpc('admin_rename_course_name', rename(robotics, 'applied robotics'))).toBeNull()
  // Renaming to the same name keeps no alias of itself.
  expect(await me.rpc('admin_rename_course_name', rename(robotics, 'applied robotics'))).toBeNull()
  await backend.inspect('aliases after renames', ALIASES)

  const enable = (id: unknown, enabled: unknown, reason: unknown = 'Not offered this year') => ({ p_course_name_id: id, p_enabled: enabled, p_reason: reason })
  expect(await me.rpcError('admin_set_course_name_enabled', enable(NOBODY, false))).toEqual({ code: 'P0002', message: 'course_name_not_found' })
  expect(await me.rpcError('admin_set_course_name_enabled', enable(robotics, false, 'no'))).toEqual({ code: '23514', message: 'course_name_reason_required' })
  expect(await me.rpc('admin_set_course_name_enabled', enable(robotics, false))).toBeNull()
  expect(await me.rpc('admin_set_course_name_enabled', enable(robotics, true, 'Offered again'))).toBeNull()
  // NULL disables.
  expect(await me.rpc('admin_set_course_name_enabled', enable(marine, null))).toBeNull()
  expect(await me.rpc('admin_set_course_name_enabled', enable(marine, null))).toBeNull()

  await backend.inspect('courses', COURSES)
  await backend.inspect('aliases', ALIASES)
  await backend.inspect('audit', AUDIT_LOG)
  await backend.inspect('events', EVENTS)
})

// course_name_aliases.test.sql
scenario('administrators add and delete course-name aliases', async (backend) => {
  const admin = await backend.user({ admin: true })
  const me = backend.as(admin)
  const canonical = await createCourse(backend, admin, 'Alias Canonical Regression')
  await createCourse(backend, admin, 'Alias Duplicate Regression')
  const add = (id: unknown, alias: unknown, reason: unknown = 'database alias test') => ({ p_course_name_id: id, p_alias: alias, p_reason: reason })

  const aliasId = await me.rpc<string>('admin_add_course_name_alias', add(canonical, '  Alternate   Canonical Name '))
  expect(await me.rpcError('admin_add_course_name_alias', add(canonical, 'Another Name', 'ab'))).toEqual({ code: '23514', message: 'course_alias_reason_required' })
  expect(await me.rpcError('admin_add_course_name_alias', add(NOBODY, 'Another Name'))).toEqual({ code: 'P0002', message: 'course_name_not_found' })
  expect(await me.rpcError('admin_add_course_name_alias', add(null, 'Another Name'))).toEqual({ code: 'P0002', message: 'course_name_not_found' })
  expect(await me.rpcError('admin_add_course_name_alias', add(canonical, 'ALTERNATE canonical name'))).toEqual({ code: '23505', message: 'course_alias_already_exists' })
  expect(await me.rpcError('admin_add_course_name_alias', add(canonical, 'Alias Duplicate Regression'))).toEqual({ code: '23505', message: 'alias_conflicts_with_course_name' })
  expect(await me.rpcError('admin_add_course_name_alias', add(canonical, 'alias canonical regression'))).toEqual({ code: '23505', message: 'alias_conflicts_with_course_name' })
  for (const alias of ['x', null, '  ', 'y'.repeat(161)]) {
    expect(await me.rpcError('admin_add_course_name_alias', add(canonical, alias))).toEqual({ code: '23514', message: 'invalid_course_alias' })
  }

  // The admin catalogue exposes the possible names (one alias per course keeps the comparison deterministic).
  const listed = await me.rpc<ListedCourse[]>('admin_list_course_names', {})
  const row = listed.find((course) => course.course_name_id === canonical)
  expect(row).toMatchObject({ course_name: 'Alias Canonical Regression', status: 'active', source: 'admin', alias_count: 1, section_count: 0 })
  expect(row?.aliases).toMatchObject([{ id: aliasId, alias: 'Alternate Canonical Name', source: 'admin', learned_count: 1 }])
  expect(listed.map((course) => course.course_name)).toEqual([...listed.map((course) => course.course_name)].sort())

  const remove = (id: unknown, reason: unknown = 'Wrong alias') => ({ p_alias_id: id, p_reason: reason })
  expect(await me.rpcError('admin_delete_course_name_alias', remove(aliasId, 'no'))).toEqual({ code: '23514', message: 'course_alias_reason_required' })
  expect(await me.rpcError('admin_delete_course_name_alias', remove(NOBODY))).toEqual({ code: 'P0002', message: 'course_alias_not_found' })
  expect(await me.rpc('admin_delete_course_name_alias', remove(aliasId))).toBeNull()
  expect(await me.rpcError('admin_delete_course_name_alias', remove(aliasId))).toEqual({ code: 'P0002', message: 'course_alias_not_found' })

  await backend.inspect('aliases', ALIASES)
  await backend.inspect('audit', AUDIT_LOG)
  await backend.inspect('events', EVENTS)
})

// course_name_aliases.test.sql and duplicate_class_merge_privileges.test.sql
scenario('merging course names moves aliases and sections, then folds identical sections', async (backend) => {
  const admin = await backend.user({ admin: true })
  const me = backend.as(admin)
  const [organizer, alice, bob] = [await backend.user(), await backend.user(), await backend.user()]
  const canonical = await createCourse(backend, admin, 'Robotics I')
  const duplicate = await createCourse(backend, admin, 'Robotics One')
  const disabled = await createCourse(backend, admin, 'Robotics Two')
  await me.rpc('admin_set_course_name_enabled', { p_course_name_id: disabled, p_enabled: false, p_reason: 'Not offered' })
  await me.rpc('admin_add_course_name_alias', { p_course_name_id: duplicate, p_alias: 'Robot Lab', p_reason: 'Old label' })

  const turing = await section(backend, organizer, { course: 'robotics i', teacher: 'Turing', term: 'full_year', slots: slots('A1', 'B1') })
  const turingCopy = await section(backend, organizer, { course: 'robotics one', teacher: 'Turing', term: 'full_year', slots: slots('A1', 'B1') })
  await section(backend, organizer, { course: 'robotics one', teacher: 'Hopper', term: 'full_year', slots: slots('A2') })
  await backend.as(alice).rpc('enroll_in_class', { p_class_id: turingCopy, p_academic_term: 'full_year' })
  await backend.as(bob).rpc('enroll_in_class', { p_class_id: turing, p_academic_term: 'full_year' })

  const merge = (canonicalId: unknown, duplicateId: unknown, reason: unknown = 'Same course') => ({
    p_canonical_course_name_id: canonicalId, p_duplicate_course_name_id: duplicateId, p_reason: reason,
  })
  expect(await me.rpcError('admin_merge_course_names', merge(canonical, canonical))).toEqual({ code: '23514', message: 'merge_requires_two_course_names' })
  expect(await me.rpcError('admin_merge_course_names', merge(canonical, NOBODY))).toEqual({ code: 'P0002', message: 'course_name_not_found' })
  expect(await me.rpcError('admin_merge_course_names', merge(null, null))).toEqual({ code: 'P0002', message: 'course_name_not_found' })
  expect(await me.rpcError('admin_merge_course_names', merge(disabled, duplicate))).toEqual({ code: '23514', message: 'invalid_course_name_merge_status' })
  expect(await me.rpcError('admin_merge_course_names', merge(canonical, duplicate, 'ab'))).toEqual({ code: '23514', message: 'course_name_reason_required' })

  expect(await me.rpc('admin_merge_course_names', merge(canonical, duplicate))).toBeNull()
  expect(await sections(backend, 'robotics i')).toEqual(['full_year:Hopper:hopper:active:single:A2', 'full_year:Turing:turing:active:single:A1,B1'])
  expect(await sections(backend, 'robotics one')).toEqual([])
  expect(await schedule(backend, alice)).toEqual(['full_year:active:Robotics I:Turing:A1,B1'])
  expect(await schedule(backend, bob)).toEqual(['full_year:active:Robotics I:Turing:A1,B1'])

  // A merged course can no longer be changed or merged again; a disabled duplicate can still be merged.
  expect(await me.rpcError('admin_set_course_name_enabled', { p_course_name_id: duplicate, p_enabled: true, p_reason: 'Restore' }))
    .toEqual({ code: '23514', message: 'merged_course_name_cannot_be_enabled' })
  expect(await me.rpcError('admin_merge_course_names', merge(canonical, duplicate))).toEqual({ code: '23514', message: 'invalid_course_name_merge_status' })
  expect(await me.rpcError('admin_add_course_name_alias', { p_course_name_id: duplicate, p_alias: 'Robots', p_reason: 'Merged course' }))
    .toEqual({ code: 'P0002', message: 'course_name_not_found' })
  expect(await me.rpc('admin_merge_course_names', merge(canonical, disabled, 'Disabled duplicate'))).toBeNull()

  // The canonical course now has several aliases, whose order follows their random ids: compare it by content.
  const listed = await me.rpc<ListedCourse[]>('admin_list_course_names', {}, { compare: false })
  const merged = listed.find((course) => course.course_name_id === canonical)
  expect(merged).toMatchObject({ status: 'active', section_count: 2, active_section_count: 2, alias_count: 3 })
  expect(merged?.aliases.map((alias) => `${alias.alias}:${alias.source}`).sort()).toEqual(['Robot Lab:admin', 'Robotics One:system', 'Robotics Two:system'])
  expect(merged?.aliases.map((alias) => alias.id)).toEqual(merged?.aliases.map((alias) => alias.id).sort())
  expect(listed.find((course) => course.course_name_id === duplicate)).toMatchObject({ status: 'merged', section_count: 0, alias_count: 0, aliases: [] })

  await backend.inspect('courses', COURSES)
  await backend.inspect('aliases', ALIASES)
  await backend.inspect('audit', AUDIT_LOG)
  await backend.inspect('history', HISTORY)
  await backend.inspect('events', EVENTS)
})

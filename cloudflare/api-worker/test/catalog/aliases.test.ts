import { expect, vi } from 'vitest'
import type * as Domain from '../../src/domain'
import { scenario, type CallOptions } from '../support/scenario'
import { ALIASES, createCourse, EVENTS, NOBODY } from './fixtures'

/**
 * `private.upsert_course_name_alias` has no route: the catalogue tools and
 * the screenshot importer call it in-process. For this file only it is
 * registered as an internal RPC of the port backend so the scenario can run it
 * on both backends; the oracle runs the original as the database owner
 * (adapter in `test/support/oracleAdapters.ts`).
 */
vi.mock('../../src/domain', async (importOriginal) => {
  const original = await importOriginal<typeof Domain>()
  const { upsertCourseNameAlias } = await import('../../src/domain/catalog/aliases')
  return {
    ...original,
    internalRpcs: {
      ...original.internalRpcs,
      upsert_course_name_alias: {
        roles: ['service'],
        handler: (ctx, args) => upsertCourseNameAlias(
          ctx,
          args.uuid('target_course_name_id'),
          args.text('input_alias'),
          args.text('alias_source') as string,
          args.uuid('import_id', { default: null }),
          args.uuid('actor_id', { default: null }),
          args.bool('write_learning_event', { default: false }) === true,
        ),
      },
    } satisfies typeof original.internalRpcs,
  }
})

const AS_OWNER: CallOptions = { oracleCaller: 'owner' }
const IMPORT_ID = '00000000-0000-4000-8000-0000000000aa'

function upsert(courseId: string | null, alias: string | null, source: string, extra: Record<string, unknown> = {}) {
  return { target_course_name_id: courseId, input_alias: alias, alias_source: source, ...extra }
}

scenario('upsert_course_name_alias learns, refreshes and refuses aliases', async (backend) => {
  const admin = await backend.user({ admin: true })
  const robotics = await createCourse(backend, admin, 'Applied Robotics')
  const marine = await createCourse(backend, admin, 'Marine Biology')
  const merged = await createCourse(backend, admin, 'Robotics Merged')
  await backend.as(admin).rpc('admin_merge_course_names', {
    p_canonical_course_name_id: robotics, p_duplicate_course_name_id: merged, p_reason: 'Fixture merge',
  })
  const service = backend.service

  // A correction learned from an import: logged, attributed to an existing profile.
  const learned = await service.rpc<string>('upsert_course_name_alias', upsert(robotics, '  Robotics   Lab ', 'import_correction', {
    import_id: IMPORT_ID, actor_id: admin.id, write_learning_event: true,
  }), AS_OWNER)
  // Seeing it again refreshes it; only corrections count as another learning, and the import id is kept.
  expect(await service.rpc('upsert_course_name_alias', upsert(robotics, 'ROBOTICS LAB', 'import_correction', { write_learning_event: true }), AS_OWNER)).toBe(learned)
  expect(await service.rpc('upsert_course_name_alias', upsert(robotics, 'robotics lab', 'system'), AS_OWNER)).toBe(learned)

  // An unknown actor is not recorded; without the flag nothing is logged.
  await service.rpc('upsert_course_name_alias', upsert(marine, 'Ocean Science', 'migration', { actor_id: NOBODY }), AS_OWNER)
  await service.rpc('upsert_course_name_alias', upsert(marine, 'Sea Life', 'admin', { actor_id: NOBODY, write_learning_event: true }), AS_OWNER)

  // Refused: another course's alias, too short or long, blank, the course's own or another live name, a missing or merged course.
  const refused = [
    upsert(marine, 'Robotics Lab', 'import_correction'),
    upsert(robotics, 'R', 'admin'),
    upsert(robotics, 'r'.repeat(161), 'admin'),
    upsert(robotics, '   ', 'admin'),
    upsert(robotics, null, 'admin'),
    upsert(robotics, 'applied robotics', 'admin'),
    upsert(robotics, 'Marine Biology', 'admin'),
    upsert(NOBODY, 'Lost Alias', 'admin'),
    upsert(null, 'Lost Alias', 'admin'),
    upsert(merged, 'Merged Alias', 'admin'),
  ]
  for (const args of refused) expect(await service.rpc('upsert_course_name_alias', args, AS_OWNER)).toBeNull()
  // A merged course's name is no longer a live name: the merge kept it as an alias, which is refreshed.
  expect(await service.rpc('upsert_course_name_alias', upsert(robotics, 'Robotics Merged', 'system'), AS_OWNER)).not.toBeNull()

  expect(await service.rpcError('upsert_course_name_alias', upsert(robotics, 'Robot Club', 'guess'), AS_OWNER))
    .toEqual({ code: '23514', message: 'invalid_course_alias_source' })
  // The source is checked before anything else, even when the alias would be refused.
  expect(await service.rpcError('upsert_course_name_alias', upsert(NOBODY, 'R', 'guess'), AS_OWNER))
    .toEqual({ code: '23514', message: 'invalid_course_alias_source' })

  await backend.inspect('aliases', ALIASES)
  await backend.inspect('events', EVENTS)
})

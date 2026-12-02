import { expect, vi } from 'vitest'
import type * as Domain from '../../src/domain'
import { scenario, type CallOptions, type ScenarioBackend } from '../support/scenario'
import { courseId, EVENTS, HISTORY, schedule, section, sections, slots } from './fixtures'

/**
 * `private.merge_class_records` and `private.coalesce_duplicate_classes_for_course`
 * have no route: the admin and catalog domains call them in-process. For this
 * file only, they are registered as internal RPCs of the port backend so the
 * scenarios can run them on both backends; the oracle runs the original
 * functions as the database owner (adapters in `test/support/oracleAdapters.ts`).
 */
vi.mock('../../src/domain', async (importOriginal) => {
  const original = await importOriginal<typeof Domain>()
  const { coalesceDuplicateClassesForCourse, mergeClassRecords } = await import('../../src/domain/schedule/merge')
  return {
    ...original,
    internalRpcs: {
      ...original.internalRpcs,
      merge_class_records: {
        roles: ['service'],
        handler: (ctx, args) => {
          mergeClassRecords(ctx, args.uuid('canonical_class_id'), args.uuid('duplicate_class_id'), args.uuid('actor_id'), args.text('action_reason'))
          return null
        },
      },
      coalesce_duplicate_classes_for_course: {
        roles: ['service'],
        handler: (ctx, args) => coalesceDuplicateClassesForCourse(ctx, args.uuid('target_course_name_id'), args.uuid('actor_id'), args.text('action_reason')),
      },
    } satisfies typeof original.internalRpcs,
  }
})

const AS_OWNER: CallOptions = { oracleCaller: 'owner' }

function merge(canonical: string | null, duplicate: string | null, actorId: string | null, reason: string | null = 'Duplicate section') {
  return { canonical_class_id: canonical, duplicate_class_id: duplicate, actor_id: actorId, action_reason: reason }
}

/** Makes a section a duplicate of another by renaming its teacher (a fixture change the API cannot make). */
async function renameTeacher(backend: ScenarioBackend, classId: string, teacher: string): Promise<void> {
  await backend.sql({
    pg: 'update public.classes set teacher_last_name = $2 where id = $1',
    sqlite: 'update classes set teacher_last_name = ?2, normalized_teacher_last_name = lower(?2) where id = ?1',
  }, [classId, teacher])
}

/** Fixture changes made with privileged SQL fire the oracle's triggers but not the port's: start the log afresh. */
async function clearEventLog(backend: ScenarioBackend): Promise<void> {
  await backend.sql({ pg: 'delete from public.event_logs', sqlite: 'delete from event_logs' })
}

const AUDIT = {
  pg: `select administrator_id, action_type, target_type, target_id, before_values, after_values, reason
       from public.audit_logs order by created_at, target_id`,
  sqlite: `select administrator_id, action_type, target_type, target_id, before_values, after_values, reason
       from audit_logs order by created_at, target_id`,
}

// Ported from merged_class_deletion.test.sql and duplicate_class_merge_privileges.test.sql.
scenario('merge_class_records folds a duplicate section into the canonical one', async (backend) => {
  const admin = await backend.user({ admin: true })
  const organizer = await backend.user()
  const [movedOnly, activeCanonical, activeDuplicate, termClash] = [await backend.user(), await backend.user(), await backend.user(), await backend.user()]
  const smith = await section(backend, organizer, { course: 'academic physics', teacher: 'Smith', term: 'full_year', slots: slots('A8', 'B8') })
  const smyth = await section(backend, organizer, { course: 'academic physics', teacher: 'Smyth', term: 'full_year', slots: slots('A8', 'B8') })
  const jones = await section(backend, organizer, { course: 'academic physics', teacher: 'Jones', term: 'full_year', slots: slots('A3') })
  const poe = await section(backend, organizer, { course: 'creative writing', teacher: 'Poe', term: 'semester_1', slots: slots('B2') })
  const hugo = await section(backend, organizer, { course: 'creative writing', teacher: 'Hugo', term: 'semester_2', slots: slots('B2') })
  const enroll = (classId: string, term = 'full_year') => ({ p_class_id: classId, p_academic_term: term })
  const remove = (enrollmentId: string) => ({ p_enrollment_id: enrollmentId })

  await backend.as(movedOnly).rpc('enroll_in_class', enroll(smyth))
  await backend.as(activeCanonical).rpc('remove_enrollment', remove(await backend.as(activeCanonical).rpc<string>('enroll_in_class', enroll(smyth))))
  await backend.as(activeCanonical).rpc('enroll_in_class', enroll(smith))
  await backend.as(activeDuplicate).rpc('remove_enrollment', remove(await backend.as(activeDuplicate).rpc<string>('enroll_in_class', enroll(smith))))
  await backend.as(activeDuplicate).rpc('enroll_in_class', enroll(smyth))
  await backend.as(termClash).rpc('remove_enrollment', remove(await backend.as(termClash).rpc<string>('enroll_in_class', enroll(poe, 'semester_1'))))
  await backend.as(termClash).rpc('enroll_in_class', enroll(hugo, 'semester_2'))
  await backend.sql({
    pg: `insert into public.reports (reporter_id, reported_class_id, reason_category, explanation) values ($1, $2, 'duplicate_class', 'Same section')`,
    sqlite: `insert into reports (reporter_id, reported_class_id, reason_category, explanation) values (?, ?, 'duplicate_class', 'Same section')`,
  }, [movedOnly.id, smyth])
  await backend.sql({ pg: `update public.classes set status = 'archived' where id = $1`, sqlite: `update classes set status = 'archived' where id = ?` }, [jones])
  await clearEventLog(backend)

  const service = backend.service
  expect(await service.rpcError('merge_class_records', merge(smith, smith, admin.id), AS_OWNER)).toEqual({ code: '23514', message: 'merge_requires_two_classes' })
  expect(await service.rpcError('merge_class_records', merge(smith, '00000000-0000-4000-8000-00000000ffff', admin.id), AS_OWNER))
    .toEqual({ code: 'P0002', message: 'class_not_found' })
  expect(await service.rpcError('merge_class_records', merge(null, null, admin.id), AS_OWNER)).toEqual({ code: 'P0002', message: 'class_not_found' })
  expect(await service.rpcError('merge_class_records', merge(jones, smyth, admin.id), AS_OWNER)).toEqual({ code: '23514', message: 'canonical_class_must_be_active' })
  expect(await service.rpcError('merge_class_records', merge(smith, jones, admin.id), AS_OWNER)).toEqual({ code: '23514', message: 'duplicate_class_must_be_active' })
  // Combining a Semester 1 and a Semester 2 enrollment would make it full year, which a semester section refuses.
  expect(await service.rpcError('merge_class_records', merge(poe, hugo, admin.id), AS_OWNER)).toEqual({ code: '23514', message: 'class_term_locked' })

  expect(await service.rpc('merge_class_records', merge(smith, smyth, admin.id), AS_OWNER)).toBeNull()
  expect(await sections(backend, 'academic physics')).toEqual(['full_year:Jones:jones:archived:single:A3', 'full_year:Smith:smith:active:single:A8,B8'])
  expect(await schedule(backend, movedOnly)).toEqual(['full_year:active:Academic Physics:Smith:A8,B8'])
  expect(await schedule(backend, activeCanonical)).toEqual(['full_year:active:Academic Physics:Smith:A8,B8'])
  expect(await schedule(backend, activeDuplicate)).toEqual(['full_year:active:Academic Physics:Smith:A8,B8'])
  expect(await schedule(backend, termClash)).toEqual(['semester_1:inactive:Creative Writing:Poe:B2', 'semester_2:active:Creative Writing:Hugo:B2'])
  const reports = await backend.inspect<{ target: string }>('reports', {
    pg: `select case when reported_class_id = $1 then 'canonical' else coalesce(reported_class_id::text, 'none') end as target from public.reports`,
    sqlite: `select case when reported_class_id = ? then 'canonical' else coalesce(reported_class_id, 'none') end as target from reports`,
  }, [smith])
  expect(reports).toEqual([{ target: 'canonical' }])
  const audit = await backend.inspect<{ after_values: Record<string, unknown>; before_values: Record<string, unknown> }>('audit', AUDIT)
  expect(audit).toHaveLength(1)
  expect(audit[0].after_values).toEqual({ canonical_class_id: smith, duplicate_class_id: smyth, duplicate_deleted: true })
  // Three students plus the organizer's inactive enrollment from creating the section.
  expect(audit[0].before_values).toMatchObject({ duplicate_enrollment_count: 4, duplicate_report_count: 1 })
  await backend.inspect('history', HISTORY)
  await backend.inspect('events', EVENTS)

  // The merged enrollments stay valid at commit; the duplicate is gone for good.
  expect(await service.rpcError('merge_class_records', merge(smith, smyth, null), AS_OWNER)).toEqual({ code: 'P0002', message: 'class_not_found' })
})

scenario('coalesce_duplicate_classes_for_course merges each duplicate into the oldest match', async (backend) => {
  const admin = await backend.user({ admin: true })
  const organizer = await backend.user()
  const student = await backend.user()
  const physics = await courseId(backend, 'academic physics')
  const gym = await courseId(backend, 'gym')
  await section(backend, organizer, { course: 'academic physics', teacher: 'Smith', term: 'full_year', slots: slots('A8', 'B8') })
  const smyth = await section(backend, organizer, { course: 'academic physics', teacher: 'Smyth', term: 'full_year', slots: slots('A8', 'B8') })
  await section(backend, organizer, { course: 'academic physics', teacher: 'Jones', term: 'full_year', slots: slots('A3') })
  await section(backend, organizer, { course: 'academic physics', teacher: 'Jones', term: 'full_year', slots: slots('A4') })
  await section(backend, organizer, { course: 'gym', teacher: 'Coach', term: 'full_year', slots: slots('A5') })
  const trainer = await section(backend, organizer, { course: 'gym', teacher: 'Trainer', term: 'full_year', slots: slots('B5') })
  await section(backend, organizer, { course: 'gym', teacher: 'Coach', term: 'full_year', slots: slots('A6') })
  await backend.as(student).rpc('enroll_in_class', { p_class_id: smyth, p_academic_term: 'full_year' })
  await backend.as(student).rpc('enroll_in_class', { p_class_id: trainer, p_academic_term: 'full_year', p_meeting_slots: slots('B5') })
  await renameTeacher(backend, smyth, 'Smith')
  await renameTeacher(backend, trainer, 'Coach')
  await clearEventLog(backend)

  const coalesce = (course: string | null) => ({ target_course_name_id: course, actor_id: admin.id, action_reason: 'Cleanup' })
  // Flexible attendance (Gym) matches on periods only; other courses on term and exact slots.
  expect(await backend.service.rpc('coalesce_duplicate_classes_for_course', coalesce(physics), AS_OWNER)).toBe(1)
  expect(await backend.service.rpc('coalesce_duplicate_classes_for_course', coalesce(gym), AS_OWNER)).toBe(1)
  expect(await backend.service.rpc('coalesce_duplicate_classes_for_course', coalesce(gym), AS_OWNER)).toBe(0)
  expect(await backend.service.rpc('coalesce_duplicate_classes_for_course', coalesce('00000000-0000-4000-8000-00000000ffff'), AS_OWNER)).toBe(0)
  expect(await backend.service.rpc('coalesce_duplicate_classes_for_course', coalesce(null), AS_OWNER)).toBe(0)

  expect(await sections(backend, 'academic physics')).toEqual([
    'full_year:Jones:jones:active:single:A3',
    'full_year:Jones:jones:active:single:A4',
    'full_year:Smith:smith:active:single:A8,B8',
  ])
  expect(await sections(backend, 'gym')).toEqual(['full_year:Coach:coach:active:single:A5', 'full_year:Coach:coach:active:single:A6'])
  expect(await schedule(backend, student)).toEqual(['full_year:active:Academic Physics:Smith:A8,B8', 'full_year:active:Gym:Coach:B5'])
  await backend.inspect('audit', AUDIT)
  await backend.inspect('history', HISTORY)
  await backend.inspect('events', EVENTS)
})

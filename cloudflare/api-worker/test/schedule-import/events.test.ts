import { expect } from 'vitest'
import { scenario } from '../support/scenario'
import { enroll } from '../schedule-engine/fixtures'
import { section, slots } from '../schedule/fixtures'

/**
 * `record_schedule_import_event`: the browser's import activity events,
 * enriched with the server-side importer's record of the same import, and
 * course aliases learned from corrections. Ported from
 * detailed_schedule_import_logs.test.sql and extended to every branch.
 */

const IMPORT_ID = '91000000-0000-4000-8000-000000000001'
const CORRECTED_IMPORT_ID = '91000000-0000-4000-8000-000000000002'

const METRICS = {
  pg: 'select user_id, schedule_import_count from private.user_activity_metrics order by user_id',
  sqlite: 'select user_id, schedule_import_count from user_activity_metrics order by user_id',
}

const ALIASES = {
  pg: `select cn.normalized_name, a.alias, a.normalized_alias, a.source, a.source_import_id, a.created_by, a.learned_count
       from public.course_name_aliases a join public.course_names cn on cn.id = a.course_name_id
       where a.source = 'import_correction' order by a.normalized_alias`,
  sqlite: `select cn.normalized_name, a.alias, a.normalized_alias, a.source, a.source_import_id, a.created_by, a.learned_count
           from course_name_aliases a join course_names cn on cn.id = a.course_name_id
           where a.source = 'import_correction' order by a.normalized_alias`,
}

/**
 * Import activity rows, oldest first. Unlike `IMPORT_EVENTS` in support.ts, ties are broken by
 * the learned alias rather than by `target_id`, whose catalogue ids differ between backends.
 */
const IMPORT_EVENTS = {
  pg: `select log_category, event_type, actor_user_id, actor_name, subject_user_id, subject_name, target_type, target_id, result, metadata
       from public.event_logs where log_category = 'import'
       order by created_at, event_type, coalesce(metadata ->> 'alias', ''), subject_user_id nulls first`,
  sqlite: `select log_category, event_type, actor_user_id, actor_name, subject_user_id, subject_name, target_type, target_id, result, metadata
           from event_logs where log_category = 'import'
           order by created_at, event_type, coalesce(metadata ->> 'alias', ''), subject_user_id nulls first`,
}

const FAILURE_METADATA = {
  failure_stage: 'ai_response_validation',
  what_was_read: { ai_attempts: [{ attempt: 1, parsed_output: { schedule: false, issue: 'The period column is cropped out.', rows: [] } }] },
  what_was_tried: {
    configuration: { model_id: 'gemini-3.5-flash-lite' },
    image_metadata: [{ index: 1, mime_type: 'image/png', byte_size: 100 }],
  },
  failure_cause: { code: 'schedule_not_detected', message: 'The screenshot could not be used: The period column is cropped out.' },
}

scenario('import events are validated, logged, and counted', async (backend) => {
  const student = await backend.user({ name: 'Import Student', grade: 11 })
  const record = (args: Record<string, unknown>) => backend.as(student).rpc('record_schedule_import_event', args)
  const recordError = (args: Record<string, unknown>) => backend.as(student).rpcError('record_schedule_import_event', args)

  expect(await record({ p_event_type: 'schedule_import_started', p_import_id: IMPORT_ID, p_result: 'started' })).toBeNull()
  // Metadata defaults to an empty object; an empty result is stored as NULL.
  await record({ p_event_type: 'schedule_import_started', p_import_id: IMPORT_ID, p_result: '', p_metadata: null })
  await record({ p_event_type: 'schedule_import_rate_limited', p_import_id: null, p_result: null, p_metadata: { reason: 'limit' } })
  expect(await recordError({ p_event_type: 'schedule_import_unknown', p_import_id: IMPORT_ID }))
    .toEqual({ code: '22023', message: 'unsupported_import_event' })
  expect((await recordError({ p_event_type: null, p_import_id: IMPORT_ID })).code).toBe('23502')
  expect((await backend.anon.rpcError('record_schedule_import_event', { p_event_type: 'schedule_import_started', p_import_id: IMPORT_ID })).code).toBe('42501')

  await backend.inspect('events', IMPORT_EVENTS)
  await backend.inspect('metrics', METRICS)
})

scenario('failure events carry the importer\'s record of the same import', async (backend) => {
  const student = await backend.user({ name: 'Import Student', grade: 11 })
  const other = await backend.user({ name: 'Other Student', grade: 11 })
  // Only the newest backend record written for this student (or for no one) is used.
  await backend.service.rpc('record_schedule_import_backend_event', { p_user_id: other.id, p_import_id: IMPORT_ID, p_result: 'failed', p_metadata: { by: 'other' } })
  await backend.service.rpc('record_schedule_import_backend_event', { p_user_id: null, p_import_id: IMPORT_ID, p_result: 'failed', p_metadata: FAILURE_METADATA })
  await backend.as(student).rpc('record_schedule_import_event', {
    p_event_type: 'schedule_import_failed', p_import_id: IMPORT_ID, p_result: 'failed', p_metadata: { stage: 'browser' },
  })
  // A success record does not enrich a failure event, and an event of another import finds nothing.
  await backend.service.rpc('record_schedule_import_backend_event', { p_user_id: student.id, p_import_id: CORRECTED_IMPORT_ID, p_result: 'succeeded', p_metadata: {} })
  await backend.as(student).rpc('record_schedule_import_event', {
    p_event_type: 'schedule_import_no_schedule_detected', p_import_id: CORRECTED_IMPORT_ID, p_result: 'failed',
  })
  await backend.as(other).rpc('record_schedule_import_event', {
    p_event_type: 'schedule_import_course_unmatched', p_import_id: IMPORT_ID, p_result: 'needs_review',
  })

  const events = await backend.inspect<{ event_type: string; metadata: Record<string, unknown> }>('events', IMPORT_EVENTS)
  const failed = events.find((event) => event.event_type === 'schedule_import_failed')
  expect(failed?.metadata).toMatchObject({
    stage: 'browser',
    importer_failure: { code: 'schedule_not_detected' },
    original_importer_read: FAILURE_METADATA.what_was_read,
    importer_attempt: { configuration: FAILURE_METADATA.what_was_tried.configuration },
  })
})

scenario('a correction records the final schedule and learns course aliases', async (backend) => {
  const organizer = await backend.user({ name: 'Olive Organizer' })
  const student = await backend.user({ name: 'Import Student', grade: 11 })
  const biology = await section(backend, organizer, { course: 'ap biology', teacher: 'Spak', term: 'full_year', slots: slots('A1', 'B1') })
  const language = await section(backend, organizer, { course: 'ap language', teacher: 'Carter', term: 'full_year', slots: slots('A2', 'B2') })
  await enroll(backend, student, biology, 'full_year')
  await enroll(backend, student, language, 'full_year')

  const read = (name: string, teacher: string, period: number, term = 'full_year') => ({
    source_course_name: name, teacher_last_name: teacher, term,
    meeting_slots: [{ day_type: 'A', period_number: period }, { day_type: 'B', period_number: period }],
  })
  await backend.service.rpc('record_schedule_import_backend_event', {
    p_user_id: student.id, p_import_id: CORRECTED_IMPORT_ID, p_result: 'succeeded',
    p_metadata: {
      what_was_read: {
        selected_review_rows: [
          read('AP Biology (CHS)', 'Spak', 1),
          // Any teacher matches when the importer read none; an unknown term matches any.
          read('  ap   lang & comp ', 'N/A', 2, 'unknown'),
          // Grade labels, truncated names, unreadable slots and unmatched periods are skipped.
          read('11th Grade', 'Spak', 1),
          read('AP Biol...', 'Spak', 1),
          { ...read('No Slots', 'Spak', 1), meeting_slots: [{ day_type: 'A', period_number: 10 }] },
          read('Nothing There', 'Spak', 7),
        ],
      },
      what_was_tried: { ai_attempt_count: 1 },
    },
  })
  await backend.as(student).rpc('record_schedule_import_event', {
    p_event_type: 'schedule_import_corrected', p_import_id: CORRECTED_IMPORT_ID, p_result: 'succeeded',
    p_metadata: { classes_found: 2, classes_matched: 2 },
  })
  // Learning the same spelling again refreshes the alias.
  await backend.as(student).rpc('record_schedule_import_event', {
    p_event_type: 'schedule_import_review_completed', p_import_id: CORRECTED_IMPORT_ID, p_result: 'succeeded',
  })

  const events = await backend.inspect<{ event_type: string; metadata: Record<string, unknown> }>('events', IMPORT_EVENTS)
  const corrected = events.find((event) => event.event_type === 'schedule_import_corrected')
  expect(corrected?.metadata).toMatchObject({
    correction_recorded_after_atomic_replace: true,
    final_schedule_class_count: 2,
    learned_course_alias_count: 2,
    import_id: CORRECTED_IMPORT_ID,
  })
  expect(corrected?.metadata.corrected_to).toHaveLength(2)
  const aliases = await backend.inspect<{ alias: string }>('aliases', ALIASES)
  expect(aliases.map((alias) => alias.alias)).toEqual(['AP Biology (CHS)', 'ap lang & comp'])
})

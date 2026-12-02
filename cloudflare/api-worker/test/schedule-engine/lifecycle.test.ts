import { expect } from 'vitest'
import { scenario } from '../support/scenario'
import { slots } from '../schedule/fixtures'
import { ENGINE_EVENTS, JOB_ROWS, engineWorld, prediction } from './fixtures'

/**
 * The whole queue lifecycle, ported from
 * supabase/tests/database/schedule_engine.test.sql: a student queues a
 * request, the laptop worker claims it, reads its input, keeps it alive and
 * completes it, and the student reads the result.
 */

interface ClaimRow {
  job_id: string
  user_id: string
  email_notification: boolean
  attempt_count: number
  claimed_at: string
}

interface WorkerInput {
  job: Record<string, unknown>
  user: { id: string; email: string }
  current_schedule: Record<string, unknown>[]
  source_courses: { position: number; enrollment_id: string; current_course: Record<string, unknown> }[]
  replacement_courses: Record<string, unknown>[]
  available_sections: Record<string, unknown>[]
}

scenario('a request is queued, claimed, processed and read back', async (backend) => {
  const world = await engineWorld(backend)
  const { owner, other, courses, classes, enrollments } = world
  const asOwner = backend.as(owner)

  const jobId = await asOwner.rpc<string>('create_schedule_engine_job', {
    p_replacements: {
      enrollment_ids: [enrollments.language, enrollments.algebra, enrollments.chemistry],
      replacement_course_ids: [courses.literature, courses.history, courses.biology],
    },
    p_email_notification: false,
  })

  // The owner sees the queued request with its snapshots, without worker details.
  const latest = await asOwner.rpc<Record<string, unknown>>('get_my_latest_schedule_engine_job')
  expect(latest).toMatchObject({ id: jobId, status: 'queued', email_notification: false, notification_status: 'not_requested', results: [] })
  expect(latest).not.toHaveProperty('worker_id')
  expect(latest).not.toHaveProperty('user_id')
  expect((latest.source_courses as unknown[]).length).toBe(3)
  expect((latest.replacement_courses as unknown[]).length).toBe(3)
  expect(await asOwner.rpc<unknown[]>('list_my_schedule_engine_jobs')).toHaveLength(1)

  // Another student sees nothing and cannot submit the owner's enrollment.
  expect(await backend.as(other).rpc('get_my_latest_schedule_engine_job')).toBeNull()
  expect(await backend.as(other).rpc('list_my_schedule_engine_jobs')).toEqual([])
  expect(await backend.as(other).rpcError('create_schedule_engine_job', {
    p_replacements: [{ enrollment_id: enrollments.language, replacement_course_id: courses.literature }], p_email_notification: true,
  })).toEqual({ code: '42501', message: 'schedule_engine_enrollment_not_owned' })

  // The worker claims the oldest queued job; a second worker finds nothing.
  const claimed = await backend.service.rpc<ClaimRow[]>('claim_next_schedule_engine_job', { p_worker_id: ' worker-one ' })
  expect(claimed).toEqual([{ job_id: jobId, user_id: owner.id, email_notification: false, attempt_count: 1, claimed_at: expect.any(String) }])
  expect(await backend.service.rpc('claim_next_schedule_engine_job', { p_worker_id: 'worker-two' })).toEqual([])

  // The worker input carries the whole current schedule, the request, and every candidate section.
  const input = await backend.service.rpc<WorkerInput>('get_schedule_engine_worker_input', { p_job_id: jobId, p_worker_id: 'worker-one' })
  expect(input.user).toEqual({ id: owner.id, email: owner.email })
  expect(input.current_schedule).toHaveLength(4)
  expect(input.source_courses).toHaveLength(3)
  expect(input.source_courses[0].current_course).toMatchObject({ enrollment_id: enrollments.language, is_double_period: false })
  expect(input.replacement_courses).toHaveLength(3)
  const sectionIds = input.available_sections.map((entry) => entry.class_id)
  for (const classId of [classes.literature, classes.history, classes.biology, classes.gym]) expect(sectionIds).toContain(classId)
  // The observed Gym pattern (A days only) is offered without exposing who attends it.
  expect(input.available_sections).toContainEqual(expect.objectContaining({
    class_id: classes.gym, pattern_source: 'existing_enrollment', academic_term: 'full_year', meeting_slots: slots('A5'), active_enrollment_count: 1,
  }))
  expect(JSON.stringify(input.available_sections)).not.toContain(owner.id)

  // Only the claiming worker may heartbeat or complete.
  expect(await backend.service.rpc('heartbeat_schedule_engine_job', { p_job_id: jobId, p_worker_id: 'worker-one' })).toBe(true)
  expect(await backend.service.rpc('heartbeat_schedule_engine_job', { p_job_id: jobId, p_worker_id: 'worker-two' })).toBeNull()
  expect(await backend.service.rpcError('get_schedule_engine_worker_input', { p_job_id: jobId, p_worker_id: 'worker-two' }))
    .toEqual({ code: '42501', message: 'schedule_engine_job_not_claimed_by_worker' })
  const result = prediction([
    { enrollment_id: 'predicted-literature', changed_from_enrollment_id: enrollments.language, class_id: classes.literature, course_id: courses.literature, academic_term: 'full_year', meeting_slots: slots('A3', 'B3') },
    { enrollment_id: 'predicted-history', changed_from_enrollment_id: enrollments.algebra, class_id: classes.history, course_id: courses.history, academic_term: 'full_year', meeting_slots: slots('A4', 'B4') },
    { enrollment_id: 'predicted-biology', changed_from_enrollment_id: enrollments.chemistry, class_id: classes.biology, course_id: courses.biology, academic_term: 'full_year', meeting_slots: slots('A6', 'B6') },
    { enrollment_id: enrollments.gym, changed_from_enrollment_id: null, class_id: classes.gym, course_id: courses.gym, academic_term: 'full_year', meeting_slots: slots('A5') },
  ])
  expect(await backend.service.rpcError('complete_schedule_engine_job', { p_job_id: jobId, p_worker_id: 'worker-two', p_results: [result] }))
    .toEqual({ code: '42501', message: 'schedule_engine_job_not_claimed_by_worker' })
  expect(await backend.service.rpc('complete_schedule_engine_job', { p_job_id: jobId, p_worker_id: 'worker-one', p_results: [result], p_no_valid_schedule_reason: null })).toBeNull()

  // A finished job no longer heartbeats, and the owner reads the ranked result (nulls stripped at every depth).
  expect(await backend.service.rpc('heartbeat_schedule_engine_job', { p_job_id: jobId, p_worker_id: 'worker-one' })).toBeNull()
  const completed = await asOwner.rpc<{ status: string; results: { rank: number; prediction: { schedule: Record<string, unknown>[] } }[] }>('get_my_latest_schedule_engine_job')
  expect(completed.status).toBe('completed')
  expect(completed.results).toHaveLength(1)
  expect(completed.results[0].rank).toBe(1)
  expect(completed.results[0].prediction.schedule[3]).not.toHaveProperty('changed_from_enrollment_id')

  // Removing an enrollment later keeps the shared class and the request's snapshots.
  await asOwner.rpc('remove_enrollment', { p_enrollment_id: enrollments.language })
  const history = await asOwner.rpc<{ id: string; source_courses: unknown[] }[]>('list_my_schedule_engine_jobs')
  expect(history.find((job) => job.id === jobId)?.source_courses).toHaveLength(3)

  await backend.inspect('jobs', JOB_ROWS)
  await backend.inspect('results', {
    pg: 'select job_id, rank, prediction, development_placeholder::int as development_placeholder from public.schedule_engine_results order by rank',
    sqlite: 'select job_id, "rank" as rank, prediction, development_placeholder from schedule_engine_results order by "rank"',
  })
  await backend.inspect('replacement snapshots', {
    pg: `select job_id, position, enrollment_id, current_course_name_id, current_course_name, replacement_course_name_id, replacement_course_name
         from public.schedule_engine_replacements order by position`,
    sqlite: `select job_id, "position" as position, enrollment_id, current_course_name_id, current_course_name, replacement_course_name_id, replacement_course_name
             from schedule_engine_replacements order by "position"`,
  })
  await backend.inspect('target snapshots', {
    pg: 'select job_id, position, course_name_id, course_name from public.schedule_engine_replacement_courses order by position',
    sqlite: 'select job_id, "position" as position, course_name_id, course_name from schedule_engine_replacement_courses order by "position"',
  })
  const events = await backend.inspect<{ event_type: string }>('engine events', ENGINE_EVENTS)
  expect(events.map((event) => event.event_type)).toEqual([
    'schedule_engine_request_submitted', 'schedule_engine_processing_started', 'schedule_engine_processing_completed',
  ])
})

scenario('the worker can explain that no valid schedule exists', async (backend) => {
  const { owner, courses, enrollments } = await engineWorld(backend)
  const jobId = await backend.as(owner).rpc<string>('create_schedule_engine_job', {
    p_replacements: { enrollment_ids: [enrollments.language], replacement_course_ids: [courses.literature] },
  })
  await backend.service.rpc('claim_next_schedule_engine_job', { p_worker_id: 'worker-one' })
  // The three-parameter overload cannot complete without results, since the reason is NULL.
  expect(await backend.service.rpcError('complete_schedule_engine_job', { p_job_id: jobId, p_worker_id: 'worker-one', p_results: [] }))
    .toEqual({ code: '23514', message: 'schedule_engine_result_count_invalid' })
  await backend.service.rpc('complete_schedule_engine_job', {
    p_job_id: jobId, p_worker_id: 'worker-one', p_results: [],
    p_no_valid_schedule_reason: '  No existing replacement section fits without an unresolved conflict.  ',
  })
  const job = await backend.as(owner).rpc<Record<string, unknown>>('get_my_latest_schedule_engine_job')
  expect(job).toMatchObject({ status: 'completed', results: [], no_valid_schedule_reason: 'No existing replacement section fits without an unresolved conflict.' })
  const events = await backend.inspect<{ metadata: Record<string, unknown> }>('engine events', ENGINE_EVENTS)
  expect(events[2].metadata).toEqual({ status: 'completed', attempt_count: 1, result_count: 0, valid_schedule_found: false })
})

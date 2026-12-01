import { expect } from 'vitest'
import { scenario } from '../support/scenario'
import { ENGINE_EVENTS, JOB_ROWS, engineWorld, prediction } from './fixtures'

/**
 * The laptop worker's functions: claiming, failure, result validation,
 * notification recording, and who may call them. Ported from
 * schedule_engine.test.sql and extended to every error branch.
 */

const WORKER_FUNCTIONS: [string, Record<string, unknown>][] = [
  ['claim_next_schedule_engine_job', { p_worker_id: 'w' }],
  ['get_schedule_engine_worker_input', { p_job_id: '11111111-1111-4111-8111-111111111111', p_worker_id: 'w' }],
  ['heartbeat_schedule_engine_job', { p_job_id: '11111111-1111-4111-8111-111111111111', p_worker_id: 'w' }],
  ['complete_schedule_engine_job', { p_job_id: '11111111-1111-4111-8111-111111111111', p_worker_id: 'w', p_results: [] }],
  ['complete_schedule_engine_job', { p_job_id: '11111111-1111-4111-8111-111111111111', p_worker_id: 'w', p_results: [], p_no_valid_schedule_reason: 'x' }],
  ['fail_schedule_engine_job', { p_job_id: '11111111-1111-4111-8111-111111111111', p_worker_id: 'w', p_error_message: 'x' }],
  ['record_schedule_engine_notification', { p_job_id: '11111111-1111-4111-8111-111111111111', p_worker_id: 'w', p_sent: true }],
  ['list_schedule_engine_jobs_for_worker', {}],
]

scenario('worker functions are reserved for the service key', async (backend) => {
  const { owner, admin } = await engineWorld(backend)
  for (const [name, args] of WORKER_FUNCTIONS) {
    expect((await backend.anon.rpcError(name, args)).code).toBe('42501')
    expect((await backend.as(owner).rpcError(name, args)).code).toBe('42501')
    expect((await backend.as(admin).rpcError(name, args)).code).toBe('42501')
  }
  // An empty queue yields nothing to claim.
  expect(await backend.service.rpc('claim_next_schedule_engine_job', { p_worker_id: 'w' })).toEqual([])
  expect(await backend.service.rpc('list_schedule_engine_jobs_for_worker', {})).toEqual([])
})

scenario('worker ids are validated and jobs are claimed oldest first', async (backend) => {
  const { owner, other, courses, enrollments } = await engineWorld(backend)
  expect(await backend.service.rpcError('claim_next_schedule_engine_job', { p_worker_id: '   ' })).toEqual({ code: '23514', message: 'schedule_engine_worker_id_invalid' })
  expect(await backend.service.rpcError('claim_next_schedule_engine_job', { p_worker_id: null })).toEqual({ code: '23514', message: 'schedule_engine_worker_id_invalid' })
  expect(await backend.service.rpcError('claim_next_schedule_engine_job', { p_worker_id: 'w'.repeat(201) })).toEqual({ code: '23514', message: 'schedule_engine_worker_id_invalid' })

  const first = await backend.as(owner).rpc<string>('create_schedule_engine_job', {
    p_replacements: { enrollment_ids: [enrollments.language], replacement_course_ids: [courses.literature] },
  })
  const otherClass = await backend.sql<{ class_id: string }>({
    pg: 'select class_id::text as class_id from public.class_enrollments where id = $1', sqlite: 'select class_id from class_enrollments where id = ?',
  }, [enrollments.algebra])
  const otherEnrollment = await backend.as(other).rpc<string>('enroll_in_class', { p_class_id: otherClass[0].class_id, p_academic_term: 'full_year' })
  const second = await backend.as(other).rpc<string>('create_schedule_engine_job', {
    p_replacements: { enrollment_ids: [otherEnrollment], replacement_course_ids: [courses.history] }, p_email_notification: false,
  })
  const claimedFirst = await backend.service.rpc<{ job_id: string }[]>('claim_next_schedule_engine_job', { p_worker_id: 'w'.repeat(200) })
  const claimedSecond = await backend.service.rpc<{ job_id: string; email_notification: boolean }[]>('claim_next_schedule_engine_job', { p_worker_id: 'worker-two' })
  expect(claimedFirst[0].job_id).toBe(first)
  expect(claimedSecond[0]).toMatchObject({ job_id: second, email_notification: false })
  await backend.inspect('jobs', JOB_ROWS)
})

scenario('results are validated before the job is checked', async (backend) => {
  const { owner, courses, enrollments } = await engineWorld(backend)
  const jobId = await backend.as(owner).rpc<string>('create_schedule_engine_job', {
    p_replacements: { enrollment_ids: [enrollments.language], replacement_course_ids: [courses.literature] },
  })
  await backend.service.rpc('claim_next_schedule_engine_job', { p_worker_id: 'worker-one' })
  const complete = (results: unknown, reason?: string | null, workerId = 'worker-one') => backend.service.rpcError('complete_schedule_engine_job', {
    p_job_id: jobId, p_worker_id: workerId, p_results: results, ...(reason === undefined ? {} : { p_no_valid_schedule_reason: reason }),
  })
  const good = prediction([{ enrollment_id: enrollments.algebra }])
  const withoutStage: Record<string, unknown> = { ...good }
  delete withoutStage.search_stage

  expect(await complete({ schedule: [] })).toEqual({ code: '22023', message: 'schedule_engine_results_must_be_array' })
  expect(await complete('[]')).toEqual({ code: '22023', message: 'schedule_engine_results_must_be_array' })
  expect(await complete([good, good, good, good])).toEqual({ code: '23514', message: 'schedule_engine_result_count_invalid' })
  expect(await complete([], '   ')).toEqual({ code: '23514', message: 'schedule_engine_result_count_invalid' })
  expect(await complete([good], 'A reason with results')).toEqual({ code: '23514', message: 'schedule_engine_result_count_invalid' })
  expect(await complete([], 'x'.repeat(4001))).toEqual({ code: '22001', message: 'schedule_engine_no_solution_reason_too_long' })
  for (const invalid of [
    'a string',
    [good],
    { ...good, schedule: [] },
    { ...good, schedule: { enrollment_id: 'x' } },
    { ...good, schedule: null },
    { ...good, explanations: 'Because.' },
    { ...good, search_stage: 'guess' },
    withoutStage,
    { ...good, collateral_change_count: -1 },
    { ...good, collateral_change_count: 1.5 },
    { ...good, collateral_change_count: 'many' },
  ]) {
    expect(await complete([invalid])).toEqual({ code: '23514', message: 'schedule_engine_result_invalid' })
  }
  // Result validation runs before the claim check, so a wrong worker sees the result error first.
  expect(await complete([{ ...good, search_stage: 'guess' }], undefined, 'worker-two')).toEqual({ code: '23514', message: 'schedule_engine_result_invalid' })
  expect(await complete([good], undefined, '')).toEqual({ code: '42501', message: 'schedule_engine_job_not_claimed_by_worker' })

  // A missing schedule or explanations member is NULL in SQL, which does not fail the check; textual counts pass the pattern.
  await backend.service.rpc('complete_schedule_engine_job', {
    p_job_id: jobId, p_worker_id: ' worker-one ',
    p_results: [
      { search_stage: 'one_collateral_change', collateral_change_count: '2', note: null },
      { ...good, search_stage: 'displacement_chain', collateral_change_count: 12 },
    ],
  })
  const results = await backend.as(owner).rpc<{ results: { rank: number; prediction: Record<string, unknown> }[] }>('get_my_latest_schedule_engine_job')
  expect(results.results.map((result) => result.rank)).toEqual([1, 2])
  expect(results.results[0].prediction).toEqual({ search_stage: 'one_collateral_change', collateral_change_count: '2' })
  // A completed job cannot be completed again.
  expect(await complete([good])).toEqual({ code: '42501', message: 'schedule_engine_job_not_claimed_by_worker' })
})

scenario('a NULL result list completes the job with no results, as the original did', async (backend) => {
  const { owner, courses, enrollments } = await engineWorld(backend)
  const jobId = await backend.as(owner).rpc<string>('create_schedule_engine_job', {
    p_replacements: { enrollment_ids: [enrollments.language], replacement_course_ids: [courses.literature] },
  })
  await backend.service.rpc('claim_next_schedule_engine_job', { p_worker_id: 'worker-one' })
  // Every count comparison on NULL is NULL, so nothing rejects it (preserved defect of the original).
  await backend.service.rpc('complete_schedule_engine_job', { p_job_id: jobId, p_worker_id: 'worker-one', p_results: null })
  expect(await backend.as(owner).rpc('get_my_latest_schedule_engine_job')).toMatchObject({ status: 'completed', results: [] })
  await backend.inspect('engine events', ENGINE_EVENTS)
})

scenario('failures and email notifications are recorded for the claiming worker only', async (backend) => {
  const { owner, courses, enrollments } = await engineWorld(backend)
  const request = (email: boolean) => backend.as(owner).rpc<string>('create_schedule_engine_job', {
    p_replacements: { enrollment_ids: [enrollments.language], replacement_course_ids: [courses.literature] }, p_email_notification: email,
  })
  const failing = await request(true)
  const notified = await request(true)
  const silent = await request(false)

  await backend.service.rpc('claim_next_schedule_engine_job', { p_worker_id: 'worker-one' })
  expect(await backend.service.rpcError('fail_schedule_engine_job', { p_job_id: failing, p_worker_id: 'worker-two', p_error_message: 'boom' }))
    .toEqual({ code: '42501', message: 'schedule_engine_job_not_claimed_by_worker' })
  await backend.service.rpc('fail_schedule_engine_job', { p_job_id: failing, p_worker_id: 'worker-one', p_error_message: '   ' })
  expect(await backend.service.rpcError('fail_schedule_engine_job', { p_job_id: failing, p_worker_id: 'worker-one', p_error_message: 'again' }))
    .toEqual({ code: '42501', message: 'schedule_engine_job_not_claimed_by_worker' })
  expect(await backend.as(owner).rpc<unknown[]>('list_my_schedule_engine_jobs')).toContainEqual(expect.objectContaining({
    id: failing, status: 'failed', error_message: 'Schedule Engine processing failed.',
  }))
  // A failed job has no notification to record.
  expect(await backend.service.rpcError('record_schedule_engine_notification', { p_job_id: failing, p_worker_id: 'worker-one', p_sent: true }))
    .toEqual({ code: '42501', message: 'schedule_engine_notification_not_available' })

  await backend.service.rpc('claim_next_schedule_engine_job', { p_worker_id: 'worker-one' })
  await backend.service.rpc('complete_schedule_engine_job', { p_job_id: notified, p_worker_id: 'worker-one', p_results: [], p_no_valid_schedule_reason: 'Nothing fits.' })
  expect(await backend.service.rpcError('record_schedule_engine_notification', { p_job_id: notified, p_worker_id: 'worker-two', p_sent: true }))
    .toEqual({ code: '42501', message: 'schedule_engine_notification_not_available' })
  await backend.service.rpc('record_schedule_engine_notification', { p_job_id: notified, p_worker_id: 'worker-one', p_sent: false, p_error_message: `  ${'e'.repeat(2100)}  ` })
  // A NULL outcome counts as a failure; recording the same status again logs nothing new.
  await backend.service.rpc('record_schedule_engine_notification', { p_job_id: notified, p_worker_id: 'worker-one', p_sent: null })
  await backend.service.rpc('record_schedule_engine_notification', { p_job_id: notified, p_worker_id: 'worker-one', p_sent: true, p_error_message: 'ignored' })
  await backend.service.rpc('record_schedule_engine_notification', { p_job_id: notified, p_worker_id: 'worker-one', p_sent: true })
  const owned = await backend.as(owner).rpc<Record<string, unknown>[]>('list_my_schedule_engine_jobs')
  expect(owned.find((job) => job.id === notified)).toMatchObject({ notification_status: 'sent', notification_sent_at: expect.any(String) })
  expect(owned.find((job) => job.id === notified)).not.toHaveProperty('notification_error')

  // A job that did not ask for email has nothing to record.
  await backend.service.rpc('claim_next_schedule_engine_job', { p_worker_id: 'worker-one' })
  await backend.service.rpc('complete_schedule_engine_job', { p_job_id: silent, p_worker_id: 'worker-one', p_results: [prediction([{ enrollment_id: enrollments.algebra }])] })
  expect(await backend.service.rpcError('record_schedule_engine_notification', { p_job_id: silent, p_worker_id: 'worker-one', p_sent: true }))
    .toEqual({ code: '42501', message: 'schedule_engine_notification_not_available' })

  const workerView = await backend.service.rpc<Record<string, unknown>[]>('list_schedule_engine_jobs_for_worker', { p_limit: 500 })
  expect(workerView).toHaveLength(3)
  await backend.inspect('jobs', JOB_ROWS)
  const events = await backend.inspect<{ event_type: string; result: string; metadata: unknown }>('engine events', ENGINE_EVENTS)
  expect(events.map((event) => `${event.event_type}:${event.result}`)).toEqual([
    'schedule_engine_request_submitted:succeeded',
    'schedule_engine_request_submitted:succeeded',
    'schedule_engine_request_submitted:succeeded',
    'schedule_engine_processing_started:succeeded',
    'schedule_engine_processing_failed:failed',
    'schedule_engine_processing_started:succeeded',
    'schedule_engine_processing_completed:succeeded',
    'schedule_engine_notification_failed:failed',
    'schedule_engine_notification_sent:succeeded',
    'schedule_engine_processing_started:succeeded',
    'schedule_engine_processing_completed:succeeded',
  ])
})

scenario('the worker input refuses a request whose data changed', async (backend) => {
  const { owner, courses, enrollments } = await engineWorld(backend)
  const jobId = await backend.as(owner).rpc<string>('create_schedule_engine_job', {
    p_replacements: { enrollment_ids: [enrollments.language], replacement_course_ids: [courses.literature] },
  })
  // Not claimed yet.
  expect(await backend.service.rpcError('get_schedule_engine_worker_input', { p_job_id: jobId, p_worker_id: 'worker-one' }))
    .toEqual({ code: '42501', message: 'schedule_engine_job_not_claimed_by_worker' })
  await backend.service.rpc('claim_next_schedule_engine_job', { p_worker_id: 'worker-one' })
  expect(await backend.service.rpcError('get_schedule_engine_worker_input', { p_job_id: jobId, p_worker_id: null }))
    .toEqual({ code: '42501', message: 'schedule_engine_job_not_claimed_by_worker' })
  expect(await backend.service.rpcError('get_schedule_engine_worker_input', { p_job_id: null, p_worker_id: 'worker-one' }))
    .toEqual({ code: '42501', message: 'schedule_engine_job_not_claimed_by_worker' })
  await backend.as(owner).rpc('remove_enrollment', { p_enrollment_id: enrollments.language })
  expect(await backend.service.rpcError('get_schedule_engine_worker_input', { p_job_id: jobId, p_worker_id: 'worker-one' }))
    .toEqual({ code: '55000', message: 'schedule_engine_request_data_changed' })
  // The worker can still fail the job with its own message, truncated to 4000 characters.
  await backend.service.rpc('fail_schedule_engine_job', { p_job_id: jobId, p_worker_id: 'worker-one', p_error_message: 'x'.repeat(4100) })
  await backend.inspect('jobs', JOB_ROWS)
})

import { expect } from 'vitest'
import { scenario } from '../support/scenario'
import { courseId, section, slots } from '../schedule/fixtures'
import { ENGINE_EVENTS, JOB_ROWS, enroll, engineWorld } from './fixtures'

/**
 * Submitting, cancelling and listing requests: every validation branch of
 * `create_schedule_engine_job`, ported from schedule_engine.test.sql and
 * schedule_engine_study_hall_duplicates.test.sql.
 */

scenario('request validation rejects malformed, foreign and duplicate requests', async (backend) => {
  const { owner, courses, enrollments } = await engineWorld(backend)
  const me = backend.as(owner)
  const create = (replacements: unknown, email?: boolean | null) =>
    me.rpcError('create_schedule_engine_job', { p_replacements: replacements, ...(email === undefined ? {} : { p_email_notification: email }) })

  expect(await create([{ enrollment_id: enrollments.language, replacement_course_id: courses.language }], true))
    .toEqual({ code: '23514', message: 'schedule_engine_same_course_replacement' })
  expect(await create([
    { enrollment_id: enrollments.language, replacement_course_id: courses.literature },
    { enrollment_id: enrollments.language, replacement_course_id: courses.algebra },
  ])).toEqual({ code: '23505', message: 'schedule_engine_duplicate_enrollment' })
  expect(await create([
    { enrollment_id: enrollments.language, replacement_course_id: courses.literature },
    { enrollment_id: enrollments.algebra, replacement_course_id: courses.literature },
  ])).toEqual({ code: '23505', message: 'schedule_engine_duplicate_replacement_course' })
  expect(await create([])).toEqual({ code: '23514', message: 'schedule_engine_source_count_invalid' })
  const unknownId = '11111111-1111-4111-8111-111111111111'
  expect(await create(Array.from({ length: 4 }, () => ({ enrollment_id: unknownId, replacement_course_id: unknownId }))))
    .toEqual({ code: '23514', message: 'schedule_engine_source_count_invalid' })
  expect(await create({ enrollment_ids: [enrollments.language], replacement_course_ids: [courses.literature, courses.history, courses.biology, courses.chemistry] }))
    .toEqual({ code: '23514', message: 'schedule_engine_replacement_course_count_invalid' })
  expect(await create({ enrollment_ids: [enrollments.language], replacement_course_ids: [] }))
    .toEqual({ code: '23514', message: 'schedule_engine_replacement_course_count_invalid' })

  // Shape errors.
  expect(await create('not a request')).toEqual({ code: '22023', message: 'schedule_engine_request_must_be_object' })
  expect(await create(7)).toEqual({ code: '22023', message: 'schedule_engine_request_must_be_object' })
  expect(await create(null)).toEqual({ code: '22023', message: 'schedule_engine_request_must_be_object' })
  expect(await create({ enrollment_ids: 'x', replacement_course_ids: [courses.literature] })).toEqual({ code: '23514', message: 'schedule_engine_request_incomplete' })
  expect(await create({ enrollment_ids: null, replacement_course_ids: [courses.literature] })).toEqual({ code: '23514', message: 'schedule_engine_request_incomplete' })
  expect(await create({ enrollment_ids: ['   '], replacement_course_ids: [courses.literature] })).toEqual({ code: '23514', message: 'schedule_engine_request_incomplete' })
  expect(await create({ enrollment_ids: [enrollments.language], replacement_course_ids: [42] })).toEqual({ code: '23514', message: 'schedule_engine_request_incomplete' })
  // An old-style pair without its replacement is incomplete.
  expect(await create([{ enrollment_id: enrollments.language }])).toEqual({ code: '23514', message: 'schedule_engine_request_incomplete' })

  // Ids must parse and resolve.
  expect((await create({ enrollment_ids: ['not-a-uuid'], replacement_course_ids: [courses.literature] })).code).toBe('22P02')
  expect(await create({ enrollment_ids: [unknownId], replacement_course_ids: [courses.literature] })).toEqual({ code: '42501', message: 'schedule_engine_enrollment_not_owned' })
  expect(await create({ enrollment_ids: [enrollments.language], replacement_course_ids: [unknownId] })).toEqual({ code: '23503', message: 'schedule_engine_replacement_course_invalid' })
  const disabledStudyHall = await courseId(backend, 'study hall')
  expect(await create({ enrollment_ids: [enrollments.language], replacement_course_ids: [disabledStudyHall] })).toEqual({ code: '23503', message: 'schedule_engine_replacement_course_invalid' })

  // Nothing was queued and nothing logged.
  expect(await backend.inspect('jobs', JOB_ROWS)).toEqual([])
  expect(await backend.inspect('engine events', ENGINE_EVENTS)).toEqual([])
})

scenario('an object without either list queues an empty request, as the original did', async (backend) => {
  const { owner } = await engineWorld(backend)
  // Every comparison on the missing lists is NULL, so no check fires (preserved defect of the original).
  const jobId = await backend.as(owner).rpc<string>('create_schedule_engine_job', { p_replacements: {} })
  expect(await backend.as(owner).rpc('get_my_latest_schedule_engine_job')).toMatchObject({
    id: jobId, status: 'queued', email_notification: true, notification_status: 'pending', source_courses: [], replacement_courses: [],
  })
  const events = await backend.inspect<{ metadata: unknown }>('engine events', ENGINE_EVENTS)
  expect(events[0].metadata).toEqual({ source_course_count: null, replacement_course_count: null, email_notification: true })
})

scenario('Study Hall may be requested twice, other courses may not', async (backend) => {
  const { organizer, owner, enrollments } = await engineWorld(backend)
  const studyHall = await courseId(backend, 'study hall - nash')
  const biology = await courseId(backend, 'ap biology')
  await section(backend, organizer, { course: 'study hall - nash', teacher: 'N/A', term: 'semester_1', slots: slots('A3', 'B3') })

  const jobId = await backend.as(owner).rpc<string>('create_schedule_engine_job', {
    p_replacements: { enrollment_ids: [enrollments.language, enrollments.algebra], replacement_course_ids: [studyHall, studyHall] },
    p_email_notification: null,
  })
  const job = await backend.as(owner).rpc<{ replacement_courses: { course_id: string }[]; email_notification: boolean }>('get_my_latest_schedule_engine_job')
  expect(job.replacement_courses.map((course) => course.course_id)).toEqual([studyHall, studyHall])
  // A NULL preference means "notify me".
  expect(job.email_notification).toBe(true)
  expect(jobId).toEqual(expect.any(String))

  expect(await backend.as(owner).rpcError('create_schedule_engine_job', {
    p_replacements: { enrollment_ids: [enrollments.language, enrollments.algebra], replacement_course_ids: [biology, biology] },
    p_email_notification: false,
  })).toEqual({ code: '23505', message: 'schedule_engine_duplicate_replacement_course' })
})

scenario('at most five requests may be active and cancelling frees a slot', async (backend) => {
  const { owner, other, admin, courses, enrollments } = await engineWorld(backend)
  const me = backend.as(owner)
  const request = { p_replacements: [{ enrollment_id: enrollments.language, replacement_course_id: courses.literature }], p_email_notification: true }
  const ids: string[] = []
  for (let index = 0; index < 5; index += 1) ids.push(await me.rpc<string>('create_schedule_engine_job', request))
  expect(await me.rpcError('create_schedule_engine_job', request)).toEqual({ code: '23514', message: 'schedule_engine_too_many_active_jobs' })

  // Newest first, limited to 1..100.
  const listed = await me.rpc<{ id: string }[]>('list_my_schedule_engine_jobs')
  expect(listed.map((job) => job.id)).toEqual([...ids].reverse())
  expect(await me.rpc<unknown[]>('list_my_schedule_engine_jobs', { p_limit: 0 })).toHaveLength(1)
  expect(await me.rpc<unknown[]>('list_my_schedule_engine_jobs', { p_limit: 2 })).toHaveLength(2)
  expect(await me.rpc<unknown[]>('list_my_schedule_engine_jobs', { p_limit: null })).toHaveLength(5)

  // Another student cannot cancel; the owner can, once.
  expect(await backend.as(other).rpcError('cancel_my_schedule_engine_job', { p_job_id: ids[4] })).toEqual({ code: '42501', message: 'schedule_engine_job_not_cancellable' })
  await me.rpc('cancel_my_schedule_engine_job', { p_job_id: ids[4] })
  expect(await me.rpcError('cancel_my_schedule_engine_job', { p_job_id: ids[4] })).toEqual({ code: '42501', message: 'schedule_engine_job_not_cancellable' })
  expect(await me.rpcError('cancel_my_schedule_engine_job', { p_job_id: null })).toEqual({ code: '42501', message: 'schedule_engine_job_not_cancellable' })
  expect(await me.rpc('get_my_latest_schedule_engine_job')).toMatchObject({ id: ids[4], status: 'cancelled', notification_status: 'pending' })
  const sixth = await me.rpc<string>('create_schedule_engine_job', request)

  // A processing job can no longer be cancelled.
  await backend.service.rpc('claim_next_schedule_engine_job', { p_worker_id: 'worker-one' })
  expect(await me.rpcError('cancel_my_schedule_engine_job', { p_job_id: ids[0] })).toEqual({ code: '42501', message: 'schedule_engine_job_not_cancellable' })

  // Administrators see queued jobs first, newest first, with worker details; the limit picks queued jobs before others.
  const adminView = await backend.as(admin).rpc<{ id: string; user_name: string; worker_id?: string }[]>('admin_list_schedule_engine_jobs')
  expect(adminView.map((job) => job.id)).toEqual([sixth, ids[4], ids[3], ids[2], ids[1], ids[0]])
  expect(adminView[0].user_name).toBe('Engine Owner')
  expect(adminView[5].worker_id).toBe('worker-one')
  expect((await backend.as(admin).rpc<{ id: string }[]>('admin_list_schedule_engine_jobs', { p_limit: 2 })).map((job) => job.id)).toEqual([ids[2], ids[1]])
  expect(await backend.as(owner).rpcError('admin_list_schedule_engine_jobs')).toEqual({ code: '42501', message: 'administrator_access_required' })

  // The worker's control panel lists processing, then queued, then the rest, oldest first.
  const workerView = await backend.service.rpc<{ id: string; status: string }[]>('list_schedule_engine_jobs_for_worker')
  expect(workerView.map((job) => job.id)).toEqual([ids[0], ids[1], ids[2], ids[3], sixth, ids[4]])
  expect(await backend.service.rpc<unknown[]>('list_schedule_engine_jobs_for_worker', { p_limit: 1 })).toHaveLength(1)

  await backend.inspect('jobs', JOB_ROWS)
  const events = await backend.inspect<{ event_type: string; actor_user_id: string | null }>('engine events', ENGINE_EVENTS)
  const cancelled = events.find((event) => event.event_type === 'schedule_engine_request_cancelled')
  expect(cancelled?.actor_user_id).toBe(owner.id)
})

scenario('only signed-in active accounts may use the student functions', async (backend) => {
  const { owner, courses, enrollments } = await engineWorld(backend)
  const suspended = await backend.user({ name: 'Sam Suspended', suspended: 'Spam' })
  const request = { p_replacements: { enrollment_ids: [enrollments.language], replacement_course_ids: [courses.literature] } }
  const jobId = await backend.as(owner).rpc<string>('create_schedule_engine_job', request)

  for (const [name, args] of [
    ['create_schedule_engine_job', request],
    ['cancel_my_schedule_engine_job', { p_job_id: jobId }],
    ['get_my_latest_schedule_engine_job', {}],
    ['list_my_schedule_engine_jobs', {}],
    ['admin_list_schedule_engine_jobs', {}],
  ] as const) {
    expect((await backend.anon.rpcError(name, args)).code).toBe('42501')
    expect((await backend.service.rpcError(name, args)).code).toBe('42501')
  }
  for (const name of ['create_schedule_engine_job', 'get_my_latest_schedule_engine_job', 'list_my_schedule_engine_jobs'] as const) {
    expect(await backend.as(suspended).rpcError(name, name === 'create_schedule_engine_job' ? request : {})).toEqual({ code: '42501', message: 'active_account_required' })
  }
  expect(await backend.as(suspended).rpcError('cancel_my_schedule_engine_job', { p_job_id: jobId })).toEqual({ code: '42501', message: 'active_account_required' })
  expect((await backend.as(owner).rpcError('cancel_my_schedule_engine_job', { p_job_id: 'nope' })).code).toBe('22P02')
})

scenario('a semester Gym attendance pattern is a valid source enrollment', async (backend) => {
  const { organizer, other } = await engineWorld(backend)
  const gym = await section(backend, organizer, { course: 'gym', teacher: 'Winters', term: 'semester_2', slots: slots('A8', 'B8') })
  const enrollmentId = await enroll(backend, other, gym, 'semester_2', slots('A8', 'B8'))
  const literature = await courseId(backend, 'ap literature')
  const jobId = await backend.as(other).rpc<string>('create_schedule_engine_job', {
    p_replacements: { enrollment_ids: [enrollmentId], replacement_course_ids: [literature] }, p_email_notification: false,
  })
  expect(await backend.as(other).rpc('list_my_schedule_engine_jobs')).toEqual([expect.objectContaining({ id: jobId })])
})

import { expect } from 'vitest'
import { scenario, type ScenarioBackend, type TestUser } from '../support/scenario'
import { EVENTS, HISTORY, schedule, section, slots, type Slot } from '../schedule/fixtures'
import { ENGINE_EVENTS, JOB_ROWS, engineWorld, enroll, prediction, type EngineWorld } from './fixtures'

/**
 * `apply_schedule_engine_prediction`: a student makes one of their completed
 * predictions their schedule. Ported from the apply cases of
 * schedule_engine.test.sql and schedule_engine_apply_regression.test.sql,
 * and extended to every error branch.
 */

type Entry = {
  enrollment_id: string | null
  changed_from_enrollment_id: string | null
  class_id: string
  course_id: string
  teacher_last_name: string
  academic_term: string
  meeting_slots: Slot[]
}

function entry(classId: string, courseId: string, teacher: string, meetingSlots: Slot[], origin: string | null, changed = false, term = 'full_year'): Entry {
  return {
    enrollment_id: changed ? null : origin,
    changed_from_enrollment_id: changed ? origin : null,
    class_id: classId, course_id: courseId, teacher_last_name: teacher, academic_term: term, meeting_slots: meetingSlots,
  }
}

/** The owner's current schedule with AP Language swapped for AP Literature. */
function swapLanguage({ classes, courses, enrollments }: EngineWorld): Entry[] {
  return [
    entry(classes.literature, courses.literature, 'Diaz', slots('A3', 'B3'), enrollments.language, true),
    entry(classes.algebra, courses.algebra, 'Patel', slots('A2', 'B2'), enrollments.algebra),
    entry(classes.gym, courses.gym, 'Morgan', slots('A5'), enrollments.gym),
    entry(classes.chemistry, courses.chemistry, 'Lee', slots('A7', 'B7'), enrollments.chemistry),
  ]
}

/** Queues a request to replace AP Language, then has the worker complete it with `results`. */
async function completedJob(backend: ScenarioBackend, world: EngineWorld, results: unknown[]): Promise<string> {
  const jobId = await backend.as(world.owner).rpc<string>('create_schedule_engine_job', {
    p_replacements: { enrollment_ids: [world.enrollments.language], replacement_course_ids: [world.courses.literature] },
    p_email_notification: false,
  })
  await backend.service.rpc('claim_next_schedule_engine_job', { p_worker_id: 'worker-one' })
  await backend.service.rpc('complete_schedule_engine_job', { p_job_id: jobId, p_worker_id: 'worker-one', p_results: results })
  return jobId
}

function apply(backend: ScenarioBackend, student: TestUser, jobId: string | null, rank: number | null) {
  return backend.as(student).rpcError('apply_schedule_engine_prediction', { p_job_id: jobId, p_rank: rank })
}

scenario('the owner applies a completed prediction once', async (backend) => {
  const world = await engineWorld(backend)
  const { owner, other, enrollments } = world
  const swapped = swapLanguage(world)
  const jobId = await completedJob(backend, world, [
    prediction(swapped),
    prediction([{ ...swapped[0], changed_from_enrollment_id: '' }, ...swapped.slice(1)]),
    prediction([{ ...swapped[0], changed_from_enrollment_id: 'not-a-uuid' }, ...swapped.slice(1)]),
  ])

  expect((await backend.anon.rpcError('apply_schedule_engine_prediction', { p_job_id: jobId, p_rank: 1 })).code).toBe('42501')
  const notFound = { code: 'P0002', message: 'schedule_engine_prediction_not_found' }
  expect(await apply(backend, other, jobId, 1)).toEqual(notFound)
  expect(await apply(backend, owner, null, 1)).toEqual(notFound)
  expect(await apply(backend, owner, '11111111-1111-4111-8111-111111111111', 1)).toEqual(notFound)
  expect(await apply(backend, owner, jobId, null)).toEqual(notFound)
  for (const rank of [0, 4, -1]) {
    expect(await apply(backend, owner, jobId, rank)).toEqual({ code: '23514', message: 'schedule_engine_result_rank_invalid' })
  }
  // A blank or malformed origin enrollment makes the prediction unusable.
  expect(await apply(backend, owner, jobId, 2)).toEqual({ code: '23514', message: 'schedule_engine_result_invalid' })
  expect(await apply(backend, owner, jobId, 3)).toEqual({ code: '23514', message: 'schedule_engine_result_invalid' })
  const suspended = await backend.user({ suspended: 'Spam' })
  expect(await apply(backend, suspended, jobId, 1)).toEqual({ code: '42501', message: 'active_account_required' })

  expect(await backend.as(owner).rpc('apply_schedule_engine_prediction', { p_job_id: jobId, p_rank: 1 })).toBe(4)
  expect(await schedule(backend, owner)).toEqual([
    'full_year:active:AP Chemistry:Lee:A7,B7',
    'full_year:active:AP Literature:Diaz:A3,B3',
    'full_year:active:Algebra 1:Patel:A2,B2',
    'full_year:active:Gym:Morgan:A5',
    'full_year:inactive:AP Language:Carter:A1,B1',
  ])
  // The schedule it started from is gone, so applying again (any rank) is stale.
  expect(await apply(backend, owner, jobId, 1)).toEqual({ code: 'P0001', message: 'schedule_engine_prediction_stale' })
  expect(await apply(backend, owner, jobId, 2)).toEqual({ code: '23514', message: 'schedule_engine_result_invalid' })

  // A request that has not been completed cannot be applied.
  const queued = await backend.as(owner).rpc<string>('create_schedule_engine_job', {
    p_replacements: { enrollment_ids: [enrollments.algebra], replacement_course_ids: [world.courses.history] },
  })
  expect(await apply(backend, owner, queued, 1)).toEqual({ code: '23514', message: 'schedule_engine_job_not_completed' })

  await backend.inspect('jobs', JOB_ROWS)
  await backend.inspect('engine events', ENGINE_EVENTS)
  await backend.inspect('history', HISTORY)
})

scenario('a prediction is stale once the schedule it started from changes', async (backend) => {
  const world = await engineWorld(backend)
  const { owner } = world
  const swapped = swapLanguage(world)
  const withoutSchedule = prediction(swapped)
  delete withoutSchedule.schedule
  const jobId = await completedJob(backend, world, [
    prediction(swapped),
    // A result without a schedule passes the worker check, but starts from only the requested enrollment.
    withoutSchedule,
    prediction(swapped.slice(1)),
  ])
  const stale = { code: 'P0001', message: 'schedule_engine_prediction_stale' }
  expect(await apply(backend, owner, jobId, 2)).toEqual(stale)

  // A development placeholder result is never applied.
  await backend.sql({
    pg: 'update public.schedule_engine_results set development_placeholder = true where job_id = $1 and rank = 1',
    sqlite: 'update schedule_engine_results set development_placeholder = 1 where job_id = ? and "rank" = 1',
  }, [jobId])
  expect(await apply(backend, owner, jobId, 1)).toEqual({ code: '23514', message: 'schedule_engine_development_result_not_applicable' })
  await backend.sql({
    pg: 'update public.schedule_engine_results set development_placeholder = false where job_id = $1',
    sqlite: 'update schedule_engine_results set development_placeholder = 0 where job_id = ?',
  }, [jobId])

  // The requested enrollment always counts as an origin, so a prediction that leaves its class out still
  // applies: the database checks only that it started from the current schedule. Completeness is the
  // worker's policy layer's job (schedule-engine-worker/src/schedule-policy.ts).
  expect(await backend.as(owner).rpc('apply_schedule_engine_prediction', { p_job_id: jobId, p_rank: 3 })).toBe(3)
  // That replaced the schedule the other predictions started from.
  expect(await apply(backend, owner, jobId, 1)).toEqual(stale)
  await schedule(backend, owner)
  await backend.inspect('engine events', ENGINE_EVENTS)
})

scenario('a prediction is stale once a class it started from is edited', async (backend) => {
  const world = await engineWorld(backend)
  const { owner, enrollments } = world
  const jobId = await completedJob(backend, world, [prediction(swapLanguage(world))])
  // Same enrollments, but one was edited after the request.
  await backend.as(owner).rpc('update_enrollment_schedule', { p_enrollment_id: enrollments.gym, p_academic_term: 'full_year', p_meeting_slots: slots('B5') })
  expect(await apply(backend, owner, jobId, 1)).toEqual({ code: 'P0001', message: 'schedule_engine_prediction_stale' })
  // So is one that was removed.
  await backend.as(owner).rpc('remove_enrollment', { p_enrollment_id: enrollments.algebra })
  expect(await apply(backend, owner, jobId, 1)).toEqual({ code: 'P0001', message: 'schedule_engine_prediction_stale' })
  await schedule(backend, owner)
})

scenario('an applied full-year Lunch keeps its semester pattern', async (backend) => {
  const world = await engineWorld(backend)
  const { owner, organizer } = world
  const lunchCourse = await backend.sql<{ id: string }>({
    pg: `select id::text as id from public.course_names where normalized_name = 'lunch - nash'`,
    sqlite: `select id from course_names where normalized_name = 'lunch - nash'`,
  })
  const lunch = await section(backend, organizer, { course: 'lunch - nash', teacher: 'N/A', term: 'semester_1', slots: slots('A4', 'B4') })
  // Semester 1 and Semester 2 at the same period are one full-year Lunch enrollment.
  const lunchEnrollment = await enroll(backend, owner, lunch, 'semester_1')
  await enroll(backend, owner, lunch, 'semester_2')
  await schedule(backend, owner)

  const swapped = [
    ...swapLanguage(world),
    entry(lunch, lunchCourse[0].id, 'N/A', slots('A4', 'B4'), lunchEnrollment),
  ]
  const jobId = await completedJob(backend, world, [prediction(swapped)])
  expect(await backend.as(owner).rpc('apply_schedule_engine_prediction', { p_job_id: jobId, p_rank: 1 })).toBeGreaterThan(0)
  await schedule(backend, owner)
  await backend.inspect('history', HISTORY)
  await backend.inspect('events', EVENTS)
})

scenario('applying predictions is rate limited', async (backend) => {
  const world = await engineWorld(backend)
  const { owner } = world
  const swapped = swapLanguage(world)
  const jobId = await completedJob(backend, world, [prediction(swapped)])
  // Five recent uses; failed attempts roll their own use back, so only successes count.
  for (let use = 0; use < 5; use += 1) {
    await backend.sql({
      pg: `insert into private.rate_limit_events (user_id, action_key, created_at) values ($1, 'schedule_engine_apply', now() - interval '10 minutes')`,
      sqlite: `insert into rate_limit_events (user_id, action_key, created_at) values (?, 'schedule_engine_apply', strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-10 minutes'))`,
    }, [owner.id])
  }
  expect(await apply(backend, owner, jobId, 2)).toEqual({ code: 'P0002', message: 'schedule_engine_prediction_not_found' })
  expect(await backend.as(owner).rpc('apply_schedule_engine_prediction', { p_job_id: jobId, p_rank: 1 })).toBe(4)
  expect(await apply(backend, owner, jobId, 1)).toEqual({ code: 'P0001', message: 'rate_limit_exceeded' })
  await backend.inspect('engine events', ENGINE_EVENTS)
})

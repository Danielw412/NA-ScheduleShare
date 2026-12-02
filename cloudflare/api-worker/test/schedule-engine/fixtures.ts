import type { ScenarioBackend, TestUser } from '../support/scenario'
import { courseId, section, slots, type Slot } from '../schedule/fixtures'

/**
 * Shared arrangement for the Schedule Engine scenarios, modelled on
 * supabase/tests/database/schedule_engine.test.sql: seven sections in
 * periods 1 to 7, and an owner enrolled in AP Language, Algebra 1, Gym (A
 * days only) and AP Chemistry. Everything is created through the API so both
 * backends log the same events.
 */

export interface EngineWorld {
  organizer: TestUser
  owner: TestUser
  other: TestUser
  admin: TestUser
  courses: Record<'language' | 'algebra' | 'literature' | 'history' | 'gym' | 'biology' | 'chemistry', string>
  classes: Record<'language' | 'algebra' | 'literature' | 'history' | 'gym' | 'biology' | 'chemistry', string>
  enrollments: Record<'language' | 'algebra' | 'gym' | 'chemistry', string>
}

export async function enroll(backend: ScenarioBackend, student: TestUser, classId: string, term: 'full_year' | 'semester_1' | 'semester_2', meetingSlots?: Slot[]): Promise<string> {
  return backend.as(student).rpc<string>('enroll_in_class', {
    p_class_id: classId,
    p_academic_term: term,
    ...(meetingSlots ? { p_meeting_slots: meetingSlots } : {}),
  })
}

export async function engineWorld(backend: ScenarioBackend): Promise<EngineWorld> {
  const organizer = await backend.user({ name: 'Olive Organizer' })
  const owner = await backend.user({ name: 'Engine Owner', grade: 11 })
  const other = await backend.user({ name: 'Engine Other', grade: 11 })
  const admin = await backend.user({ name: 'Ada Administrator', admin: true })

  const courses = {
    language: await courseId(backend, 'ap language'),
    algebra: await courseId(backend, 'algebra 1'),
    literature: await courseId(backend, 'ap literature'),
    history: await courseId(backend, 'ap us history'),
    gym: await courseId(backend, 'gym'),
    biology: await courseId(backend, 'ap biology'),
    chemistry: await courseId(backend, 'ap chemistry'),
  }
  const make = (course: string, teacher: string, period: number) =>
    section(backend, organizer, { course, teacher, term: 'full_year', slots: slots(`A${period}`, `B${period}`) })
  const classes = {
    language: await make('ap language', 'Carter', 1),
    algebra: await make('algebra 1', 'Patel', 2),
    literature: await make('ap literature', 'Diaz', 3),
    history: await make('ap us history', 'Nguyen', 4),
    // A flexible-attendance section defaults to a semester on both days; students may attend one day all year.
    gym: await section(backend, organizer, { course: 'gym', teacher: 'Morgan', term: 'semester_1', slots: slots('A5', 'B5') }),
    biology: await make('ap biology', 'Kim', 6),
    chemistry: await make('ap chemistry', 'Lee', 7),
  }
  const enrollments = {
    language: await enroll(backend, owner, classes.language, 'full_year'),
    algebra: await enroll(backend, owner, classes.algebra, 'full_year'),
    gym: await enroll(backend, owner, classes.gym, 'full_year', slots('A5')),
    chemistry: await enroll(backend, owner, classes.chemistry, 'full_year'),
  }
  return { organizer, owner, other, admin, courses, classes, enrollments }
}

/** The Schedule Engine activity-log rows, in call order. */
export const ENGINE_EVENTS = {
  pg: `select event_type, log_category, actor_user_id, subject_user_id, target_type, target_id, result, metadata
       from public.event_logs where event_type like 'schedule_engine%' order by created_at, event_type`,
  sqlite: `select event_type, log_category, actor_user_id, subject_user_id, target_type, target_id, result, metadata
           from event_logs where event_type like 'schedule_engine%' order by created_at, event_type`,
}

const TIMESTAMP_COLUMNS = ['notification_sent_at', 'claimed_at', 'processing_started_at', 'heartbeat_at', 'completed_at', 'failed_at', 'cancelled_at']
const JOB_COLUMNS = `id, user_id, status, notification_status, notification_error, worker_id, attempt_count, error_message, no_valid_schedule_reason,
  ${TIMESTAMP_COLUMNS.map((column) => `(${column} is not null)::int as has_${column}`).join(', ')}`

/** The stored state of every job (timestamps as present/absent), for comparing across backends. */
export const JOB_ROWS = {
  pg: `select ${JOB_COLUMNS.replace('status, notification_status', 'status::text as status, notification_status::text as notification_status')},
         email_notification::int as email_notification, (updated_at >= created_at)::int as has_updated_at
       from public.schedule_engine_jobs order by created_at`,
  sqlite: `select ${JOB_COLUMNS.replace(/::int/g, '')}, email_notification, (updated_at >= created_at) as has_updated_at
           from schedule_engine_jobs order by created_at`,
}

/** A prediction result the worker could submit. */
export function prediction(schedule: Record<string, unknown>[], extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schedule,
    collateral_change_count: 0,
    search_stage: 'direct_replacement',
    explanations: ['Direct replacements using existing sections.'],
    ...extra,
  }
}

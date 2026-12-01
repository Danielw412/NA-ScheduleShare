import { expect } from 'vitest'
import type { ScenarioBackend, TestUser } from '../support/scenario'
import { scenario } from '../support/scenario'
import { addClass, enroll } from '../sharing/fixtures'
import { ACCOUNTS, EVENT_LOG, MODERATION, quiet, ROLES } from './helpers'

const CONFIRMATION = 'RESET SCHEDULESHARE KEEP MY ADMIN ACCOUNT AND COURSE NAMES'
const PRESERVED_COURSE = '97000000-0000-4000-8000-000000000004'
const SYNC_RUN = '97000000-0000-4000-8000-000000000005'

/** A populated site: a section with enrollments, a report, sharing state, calendar rows, metrics, and a course created by a student. */
async function populate(backend: ScenarioBackend, elevated: TestUser, student: TestUser, friend: TestUser): Promise<void> {
  const algebra = await addClass(backend, { course: 'Algebra Reset', teacher: 'Noether', slots: [['A', 1]] })
  await enroll(backend, student.id, algebra, [['A', 1]])
  await enroll(backend, elevated.id, algebra, [['A', 1]])
  const statements = [
    `insert into public.course_names (id, name, normalized_name, source, created_by) values ('${PRESERVED_COURSE}', 'Reset Preserved Course', 'reset preserved course', 'approved', '${student.id}')`,
    `insert into private.bell_schedule_sync_runs (id, trigger_type, status) values ('${SYNC_RUN}', 'manual', 'succeeded')`,
    `insert into private.school_day_assignments (school_date, campus, day_type, no_school, schedule_id, source, sync_run_id) values ('2026-08-24', 'NASH', 'A', false, 'b1000000-0000-4000-8000-000000000001', 'ai', '${SYNC_RUN}')`,
    `update private.school_year_settings set last_scheduled_claim_date = '2026-08-24'`,
    `insert into public.reports (reporter_id, reported_user_id, reason_category) values ('${friend.id}', '${student.id}', 'other')`,
    `insert into public.schedule_access_grants (owner_id, viewer_id) values ('${student.id}', '${friend.id}')`,
    `insert into public.schedule_share_links (owner_id) values ('${elevated.id}')`,
    `insert into private.user_activity_metrics (user_id, share_button_press_count) values ('${student.id}', 2), ('${elevated.id}', 1)`,
    `update private.account_moderation set suspended_at = now(), suspended_by = '${student.id}', suspension_reason = 'Fixture' where user_id = '${friend.id}'`,
    `update public.profiles set full_name = 'Renamed Target', grade = 12, privacy_setting = 'school', students_visited_at = now(), last_login_at = now(), last_active_at = now() where id = '${elevated.id}'`,
  ]
  await quiet(backend, statements.join('; '), [
    `INSERT INTO course_names (id, name, normalized_name, source, created_by) VALUES ('${PRESERVED_COURSE}', 'Reset Preserved Course', 'reset preserved course', 'approved', '${student.id}')`,
    `INSERT INTO bell_schedule_sync_runs (id, trigger_type, status) VALUES ('${SYNC_RUN}', 'manual', 'succeeded')`,
    `INSERT INTO school_day_assignments (school_date, campus, day_type, no_school, schedule_id, source, sync_run_id) VALUES ('2026-08-24', 'NASH', 'A', 0, 'b1000000-0000-4000-8000-000000000001', 'ai', '${SYNC_RUN}')`,
    `UPDATE school_year_settings SET last_scheduled_claim_date = '2026-08-24'`,
    `INSERT INTO reports (reporter_id, reported_user_id, reason_category) VALUES ('${friend.id}', '${student.id}', 'other')`,
    `INSERT INTO schedule_access_grants (owner_id, viewer_id) VALUES ('${student.id}', '${friend.id}')`,
    `INSERT INTO schedule_share_links (owner_id) VALUES ('${elevated.id}')`,
    `INSERT INTO user_activity_metrics (user_id, share_button_press_count) VALUES ('${student.id}', 2), ('${elevated.id}', 1)`,
    `UPDATE account_moderation SET suspended_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), suspended_by = '${student.id}', suspension_reason = 'Fixture' WHERE user_id = '${friend.id}'`,
    `UPDATE profiles SET full_name = 'Renamed Target', normalized_name = 'renamed target', grade = 12, privacy_setting = 'school', students_visited_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), last_login_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), last_active_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = '${elevated.id}'`,
  ])
}

const COUNTS = {
  pg: `select
         (select count(*) from public.course_names)::int as course_names,
         (select count(*) from public.classes)::int as classes,
         (select count(*) from public.class_enrollments)::int as enrollments,
         (select count(*) from public.reports)::int as reports,
         (select count(*) from public.schedule_access_grants)::int as grants,
         (select count(*) from public.schedule_share_links)::int as share_links,
         (select count(*) from private.school_day_assignments)::int as calendar_assignments,
         (select count(*) from private.bell_schedule_sync_runs)::int as sync_runs,
         (select count(*) from private.bell_schedule_definitions)::int as bell_definitions,
         (select count(*) from private.school_year_settings where last_scheduled_claim_date is null)::int as unclaimed_settings,
         (select count(*) from private.user_activity_metrics)::int as metrics`,
  sqlite: `select
             (select count(*) from course_names) as course_names,
             (select count(*) from classes) as classes,
             (select count(*) from class_enrollments) as enrollments,
             (select count(*) from reports) as reports,
             (select count(*) from schedule_access_grants) as grants,
             (select count(*) from schedule_share_links) as share_links,
             (select count(*) from school_day_assignments) as calendar_assignments,
             (select count(*) from bell_schedule_sync_runs) as sync_runs,
             (select count(*) from bell_schedule_definitions) as bell_definitions,
             (select count(*) from school_year_settings where last_scheduled_claim_date is null) as unclaimed_settings,
             (select count(*) from user_activity_metrics) as metrics`,
}

const ACTOR_PROFILE = {
  pg: `select full_name, normalized_name, grade, privacy_setting::text as privacy_setting,
              case when onboarding_completed then 'yes' else 'no' end as onboarding_completed,
              students_visited_at, last_login_at, last_active_at
       from public.profiles order by id`,
  sqlite: `select full_name, normalized_name, grade, privacy_setting,
                  case when onboarding_completed = 1 then 'yes' else 'no' end as onboarding_completed,
                  students_visited_at, last_login_at, last_active_at
           from profiles order by id`,
}

scenario('the reset preview counts what a reset would remove', async (backend) => {
  const elevated = await backend.user({ superAdmin: true, name: 'Elevated Target', email: 'elevated-target@test.local' })
  const student = await backend.user()
  const friend = await backend.user()
  await backend.user({ admin: true })

  // super_admin_event_logs.test.sql: the preview is available without changing data.
  expect(await backend.as(elevated).rpc('super_admin_get_site_reset_preview')).toEqual([{
    accounts: 3, profiles: 4, classes: 0, course_names: 0, enrollments: 0, reports: 0, profile_pictures: 0, calendar_assignments: 0, sync_runs: 0,
  }])
  await populate(backend, elevated, student, friend)
  expect(await backend.as(elevated).rpc('super_admin_get_site_reset_preview')).toEqual([{
    accounts: 3, profiles: 4, classes: 1, course_names: 0, enrollments: 2, reports: 1, profile_pictures: 0, calendar_assignments: 1, sync_runs: 1,
  }])
  await backend.inspect('nothing changed', COUNTS)
  await backend.inspect('nothing logged', EVENT_LOG)
})

scenario('the reset keeps only the elevated administrator, the catalogue and the bell configuration', async (backend) => {
  const elevated = await backend.user({ superAdmin: true, name: 'Elevated Target', email: 'elevated-target@test.local' })
  const student = await backend.user()
  const friend = await backend.user()
  const admin = await backend.user({ admin: true, name: 'Normal Admin' })
  await populate(backend, elevated, student, friend)

  expect(await backend.service.rpcError('service_reset_site_data', { p_actor_id: elevated.id, p_confirmation: CONFIRMATION.toLowerCase() }))
    .toEqual({ code: '22023', message: 'site_reset_confirmation_mismatch' })
  // The actor must be an active elevated administrator.
  expect(await backend.service.rpcError('service_reset_site_data', { p_actor_id: admin.id, p_confirmation: CONFIRMATION }))
    .toEqual({ code: '42501', message: 'elevated_administrator_access_required' })
  expect(await backend.service.rpcError('service_reset_site_data', { p_actor_id: null, p_confirmation: CONFIRMATION }))
    .toEqual({ code: '42501', message: 'elevated_administrator_access_required' })
  await backend.inspect('nothing changed yet', COUNTS)

  const counts = await backend.service.rpc('service_reset_site_data', { p_actor_id: elevated.id, p_confirmation: CONFIRMATION })
  expect(counts).toEqual({
    accounts: 3, profiles: 4, classes: 1, course_names: 0, enrollments: 2, reports: 1, calendar_assignments: 1, sync_runs: 1,
  })

  // super_admin_event_logs.test.sql: all other accounts are deleted; the catalogue and bell configuration remain.
  await backend.inspect('accounts', ACCOUNTS)
  await backend.inspect('remaining data', COUNTS)
  await backend.inspect('preserved course is released from its deleted creator', {
    pg: 'select name, created_by::text as created_by from public.course_names where id = $1',
    sqlite: 'select name, created_by from course_names where id = ?',
  }, [PRESERVED_COURSE])
  // The retained profile returns to its first-run state with the name from sign-up.
  await backend.inspect('retained profile', ACTOR_PROFILE)
  await backend.inspect('retained moderation', MODERATION)
  await backend.inspect('retained roles', ROLES)
  await backend.inspect('elevated access remains', {
    pg: 'select user_id::text as user_id from private.super_admins',
    sqlite: 'select user_id from super_admins',
  })
  // Logging was off during the reset; one summary row records it under the name the actor had before.
  await backend.inspect('activity log', EVENT_LOG)

  expect(await backend.as(elevated).rpc('is_current_user_admin')).toBe(true)
  expect(await backend.as(elevated).rpc('super_admin_get_site_reset_preview')).toEqual([{
    accounts: 0, profiles: 1, classes: 0, course_names: 0, enrollments: 0, reports: 0, profile_pictures: 0, calendar_assignments: 0, sync_runs: 0,
  }])
})

scenario('a NULL reset confirmation does not stop the reset', async (backend) => {
  const elevated = await backend.user({ superAdmin: true, admin: true })
  await backend.user()
  // `confirmation <> '...'` is NULL for a NULL confirmation, so the original went ahead.
  expect(await backend.service.rpc('service_reset_site_data', { p_actor_id: elevated.id, p_confirmation: null })).toMatchObject({ accounts: 1 })
  await backend.inspect('accounts', ACCOUNTS)
  await backend.inspect('roles', ROLES)
})

scenario('the reset implementation is not reachable from the browser', async (backend) => {
  const elevated = await backend.user({ superAdmin: true })
  // In the original, `authenticated` lacked EXECUTE on it (42501); here it is not routed at all.
  const failure = await backend.as(elevated).rpcError('service_reset_site_data', { p_actor_id: elevated.id, p_confirmation: CONFIRMATION })
  expect(failure.code).toBe('PGRST202')
  expect((await backend.anon.rpcError('service_reset_site_data', { p_actor_id: elevated.id, p_confirmation: CONFIRMATION })).code).toBe('PGRST202')
  await backend.inspect('accounts', ACCOUNTS)
}, { only: { backend: 'port', reason: 'service_reset_site_data is a Worker-internal function in the port, so browsers get "not found" instead of a grant error' } })

import { expect } from 'vitest'
import { scenario } from '../support/scenario'

const EVENT_LOG = {
  pg: `select event_type, log_category, actor_user_id, subject_user_id, target_type, target_id, result, metadata, actor_name, subject_name
       from public.event_logs where event_type <> 'redundant_logs_pruned' order by created_at, event_type`,
  sqlite: `select event_type, log_category, actor_user_id, subject_user_id, target_type, target_id, result, metadata, actor_name, subject_name
           from event_logs where event_type <> 'redundant_logs_pruned' order by created_at, event_type`,
}

scenario('account state and roles reflect moderation and grants', async (backend) => {
  const student = await backend.user()
  const admin = await backend.user({ admin: true })
  const elevated = await backend.user({ superAdmin: true })
  const suspended = await backend.user({ admin: true, suspended: 'Repeated abuse' })

  expect(await backend.as(student).rpc('get_my_account_state')).toEqual([{ suspended: false, suspension_reason: null, deleted: false }])
  expect(await backend.as(suspended).rpc('get_my_account_state')).toEqual([{ suspended: true, suspension_reason: 'Repeated abuse', deleted: false }])

  expect(await backend.as(student).rpc('is_current_user_admin')).toBe(false)
  expect(await backend.as(admin).rpc('is_current_user_admin')).toBe(true)
  // A suspended administrator has no administrator rights.
  expect(await backend.as(suspended).rpc('is_current_user_admin')).toBe(false)

  expect(await backend.as(admin).rpc('is_current_user_super_admin')).toBe(false)
  expect(await backend.as(elevated).rpc('is_current_user_super_admin')).toBe(true)

  // Signed-out callers cannot execute these functions at all.
  expect((await backend.anon.rpcError('get_my_account_state')).code).toBe('42501')
  expect((await backend.anon.rpcError('is_current_user_admin')).code).toBe('42501')
})

scenario('a student completes onboarding once and cannot change grade afterwards', async (backend) => {
  const student = await backend.user({ onboarded: false, grade: null, name: 'New Student' })

  const before = await backend.as(student).rpc<Record<string, unknown>>('get_my_profile')
  expect(before).toMatchObject({ id: student.id, full_name: 'New Student', grade: null, onboarding_completed: false, privacy_setting: 'classmates' })

  await backend.as(student).rpc('complete_onboarding', { p_full_name: '  ada   LOVELACE ', p_grade: 11, p_privacy_setting: 'school' })
  const after = await backend.as(student).rpc<Record<string, unknown>>('get_my_profile')
  // Names are stored in display form.
  expect(after).toMatchObject({ full_name: 'Ada Lovelace', grade: 11, onboarding_completed: true, privacy_setting: 'school' })

  // A second attempt to change the grade is refused; only administrators may change it.
  const refused = await backend.as(student).rpcError('complete_onboarding', { p_full_name: 'Ada Lovelace', p_grade: 12, p_privacy_setting: 'school' })
  expect(refused).toMatchObject({ code: '42501', message: 'grade_changes_require_administrator' })

  // The grade rule is checked before the grade range, so an out-of-range grade is refused the same way.
  const invalidGrade = await backend.as(student).rpcError('complete_onboarding', { p_full_name: 'Ada Lovelace', p_grade: 13, p_privacy_setting: 'school' })
  expect(invalidGrade.code).toBe('42501')
  const fresh = await backend.user({ onboarded: false, grade: null })
  const outOfRange = await backend.as(fresh).rpcError('complete_onboarding', { p_full_name: 'Alan Turing', p_grade: 13, p_privacy_setting: 'school' })
  expect(outOfRange.code).toBe('23514')
  const invalidPrivacy = await backend.as(student).rpcError('complete_onboarding', { p_full_name: 'Ada Lovelace', p_grade: 11, p_privacy_setting: 'everyone' })
  expect(invalidPrivacy.code).toBe('22P02')
  const shortName = await backend.as(student).rpcError('update_my_profile', { p_full_name: 'A', p_privacy_setting: 'school' })
  expect(shortName.code).toBe('23514')

  await backend.as(student).rpc('update_my_profile', { p_full_name: 'ada ap lovelace iii', p_privacy_setting: 'private' })
  expect(await backend.as(student).rpc('get_my_profile')).toMatchObject({ full_name: 'Ada AP Lovelace III', privacy_setting: 'private', grade: 11 })

  const events = await backend.inspect<{ event_type: string; metadata: unknown }>('event log', EVENT_LOG)
  expect(events.map((event) => event.event_type)).toEqual([
    'account_created', 'profile_name_changed', 'schedule_privacy_changed', 'account_created', 'profile_name_changed', 'schedule_privacy_changed',
  ])
  expect(events[1].metadata).toEqual({ old_value: 'New Student', new_value: 'Ada Lovelace' })
})

scenario('a suspended account cannot read or edit its profile', async (backend) => {
  const suspended = await backend.user({ suspended: 'Spam', name: 'Grace Hopper' })

  expect(await backend.as(suspended).rpc('get_my_profile')).toBeNull()
  // The edit is silently ignored, exactly like an update filtered out by row level security.
  await backend.as(suspended).rpc('update_my_profile', { p_full_name: 'Someone Else', p_privacy_setting: 'school' })
  await backend.as(suspended).rpc('mark_students_visited')

  const rows = await backend.inspect('profile row', {
    pg: `select full_name, privacy_setting::text as privacy_setting, students_visited_at from public.profiles where id = $1`,
    sqlite: `select full_name, privacy_setting, students_visited_at from profiles where id = ?`,
  }, [suspended.id])
  expect(rows).toEqual([{ full_name: 'Grace Hopper', privacy_setting: 'classmates', students_visited_at: null }])
})

scenario('the students tab visit is recorded once', async (backend) => {
  const student = await backend.user()
  expect(await backend.as(student).rpc('get_my_profile')).toMatchObject({ students_visited_at: null })
  await backend.as(student).rpc('mark_students_visited')
  const first = await backend.as(student).rpc<{ students_visited_at: string }>('get_my_profile')
  expect(first.students_visited_at).toEqual(expect.any(String))
  await backend.as(student).rpc('mark_students_visited')
  const second = await backend.as(student).rpc<{ students_visited_at: string }>('get_my_profile')
  expect(second.students_visited_at).toBe(first.students_visited_at)
})

scenario('account events are validated and logged against the caller', async (backend) => {
  const student = await backend.user({ name: 'Katherine Johnson' })

  await backend.as(student).rpc('record_authenticated_event', { p_event_type: 'schedule_replaced', p_result: 'succeeded', p_metadata: { added_count: 1, token: 'never-stored' } })
  await backend.as(student).rpc('record_authenticated_event', { p_event_type: 'profile_picture_changed' })
  // Sign-in outcomes were reported by the browser in the original. Here the server records them itself
  // (test/auth/auth.test.ts), so a browser may no longer claim one.
  if (backend.kind === 'port') {
    expect(await backend.as(student).rpcError('record_authenticated_event', { p_event_type: 'login_succeeded', p_result: 'succeeded' }, { compare: false }))
      .toMatchObject({ code: '22023', message: 'unsupported_authenticated_event' })
  }
  const unsupported = await backend.as(student).rpcError('record_authenticated_event', { p_event_type: 'made_up_event' })
  expect(unsupported).toMatchObject({ code: '22023', message: 'unsupported_authenticated_event' })
  await backend.as(student).rpc('mark_user_active')

  // Failed sign-ins are logged against a hash of the address, at most once a minute.
  // In the port only the server records these; on the oracle they run with the database owner's rights.
  const asOwner = { oracleCaller: 'owner' as const }
  await backend.service.rpc('record_auth_attempt', { p_event_type: 'login_failed', p_email: ' Student01@Example.com ', p_result: 'failed', p_error_category: 'invalid_credentials' }, asOwner)
  await backend.service.rpc('record_auth_attempt', { p_event_type: 'login_failed', p_email: 'student01@example.com', p_result: 'failed', p_error_category: 'invalid_credentials' }, asOwner)
  await backend.service.rpc('record_auth_attempt', { p_event_type: 'password_reset_requested', p_email: 'nobody@example.com', p_result: 'requested' }, asOwner)
  expect(await backend.service.rpcError('record_auth_attempt', { p_event_type: 'login_succeeded', p_email: 'x@example.com' }, asOwner)).toMatchObject({ code: '22023', message: 'unsupported_auth_event' })

  await backend.service.rpc('service_record_account_event', { p_user_id: student.id, p_event_type: 'account_deletion_requested', p_result: 'succeeded' }, asOwner)
  expect(await backend.service.rpcError('service_record_account_event', { p_user_id: student.id, p_event_type: 'login_failed' }, asOwner)).toMatchObject({ code: '22023' })

  const events = await backend.inspect<{ event_type: string; metadata: Record<string, unknown>; subject_user_id: string | null; log_category: string }>('event log', EVENT_LOG)
  expect(events.map((event) => event.event_type)).toEqual([
    'account_created', 'schedule_replaced', 'profile_picture_changed', 'login_failed', 'password_reset_requested', 'account_deletion_requested',
  ])
  // Sensitive keys are stripped from metadata.
  expect(events[1].metadata).toEqual({ added_count: 1 })
  expect(events[1].log_category).toBe('audit')
  expect(events[2].log_category).toBe('audit')
  expect(events[3].subject_user_id).toBe(student.id)
  expect(events[3].metadata).toMatchObject({ error_category: 'invalid_credentials' })
  expect(String(events[3].metadata.email_hash)).toMatch(/^[0-9a-f]{64}$/)
  expect(events[4].subject_user_id).toBeNull()

  const profile = await backend.inspect<{ logged_in: number | boolean; active: number | boolean }>('login timestamps', {
    pg: `select (last_login_at is not null) as logged_in, (last_active_at is not null) as active from public.profiles where id = $1`,
    sqlite: `select (last_login_at is not null) as logged_in, (last_active_at is not null) as active from profiles where id = ?`,
  }, [student.id], { compare: false })
  expect(Boolean(profile[0].active)).toBe(true)
})

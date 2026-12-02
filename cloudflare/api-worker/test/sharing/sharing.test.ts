import { expect } from 'vitest'
import { scenario, type ScenarioBackend } from '../support/scenario'
import { addClass, enroll, exec, pinShareToken, setClassStatus, setEnrollmentsActive, setPrivacy, sharedClass } from './fixtures'

const EVENT_LOG = {
  pg: `select event_type, log_category, actor_user_id, subject_user_id, target_type, target_id, result, metadata
       from public.event_logs where event_type <> 'redundant_logs_pruned' order by created_at, event_type`,
  sqlite: `select event_type, log_category, actor_user_id, subject_user_id, target_type, target_id, result, metadata
           from event_logs where event_type <> 'redundant_logs_pruned' order by created_at, event_type`,
}

const SHARE_LINKS = {
  pg: `select id, owner_id, token, enabled::int as enabled from public.schedule_share_links order by created_at`,
  sqlite: `select id, owner_id, token, enabled = 1 as enabled from schedule_share_links order by created_at`,
}

const TOKEN = '99300000-0000-4000-8000-000000000001'

const GENERIC = { available: false, owner_name: null, schedule: [] }

/** Turns a link off or on the way an operator would, without logging (the API has no such call). */
async function setLinkEnabled(backend: ScenarioBackend, ownerId: string, enabled: boolean): Promise<void> {
  await exec(
    backend,
    `with suppressed as (select set_config('app.suppress_event_logs', 'on', true))
     update public.schedule_share_links set enabled = $2 from suppressed where owner_id = $1`,
    'update schedule_share_links set enabled = ? where owner_id = ?',
    backend.kind === 'oracle' ? [ownerId, enabled] : [enabled ? 1 : 0, ownerId],
  )
}

scenario('a student creates one stable share link and anyone with the token sees the bounded schedule', async (backend) => {
  const owner = await backend.user({ name: 'Share Owner', privacy: 'classmates', grade: 11 })
  const visitor = await backend.user({ name: 'Other Student' })

  // Nothing to share before the student has a schedule.
  expect(await backend.as(owner).rpcError('get_or_create_schedule_share')).toMatchObject({ code: 'P0002', message: 'schedule_required' })

  await sharedClass(backend, { course: 'Preview Biology', teacher: 'Darwin', slots: [['A', 2], ['B', 2]] }, [owner.id])
  await sharedClass(backend, { course: 'World History', teacher: 'Herodotus', slots: [['A', 3]], term: 'semester_1', termPolicy: 'semester' }, [owner.id])
  await sharedClass(backend, { course: 'Studio Art', teacher: 'Kahlo', slots: [['A', 3]], term: 'semester_2', termPolicy: 'semester' }, [owner.id])
  // An archived section and an inactive enrollment never appear on the share page.
  await sharedClass(backend, { course: 'Old Chemistry', teacher: 'Curie', slots: [['B', 4]], status: 'archived' }, [owner.id])
  const music = await addClass(backend, { course: 'Choir Music', teacher: 'Bach', slots: [['B', 5]] })
  await enroll(backend, owner.id, music, [['B', 5]], { active: false })

  const created = await backend.as(owner).rpc<string>('get_or_create_schedule_share')
  expect(created).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
  // The token is stable and reused.
  expect(await backend.as(owner).rpc('get_or_create_schedule_share')).toBe(created)
  await pinShareToken(backend, owner.id, TOKEN)
  const token = await backend.as(owner).rpc<string>('get_or_create_schedule_share')
  expect(token).toBe(TOKEN)

  const expected = {
    available: true,
    owner_name: 'Share Owner',
    schedule: [
      { day_type: 'A', period_number: 2, course_name: 'Preview Biology', teacher_last_name: 'Darwin', academic_term: 'full_year' },
      { day_type: 'A', period_number: 3, course_name: 'World History', teacher_last_name: 'Herodotus', academic_term: 'semester_1' },
      { day_type: 'A', period_number: 3, course_name: 'Studio Art', teacher_last_name: 'Kahlo', academic_term: 'semester_2' },
      { day_type: 'B', period_number: 2, course_name: 'Preview Biology', teacher_last_name: 'Darwin', academic_term: 'full_year' },
    ],
  }
  const shared = await backend.anon.rpc('get_public_schedule_share', { p_token: token })
  expect(shared).toEqual(expected)
  // No account ids, class ids, or emails leave the database.
  expect(JSON.stringify(shared)).not.toMatch(/00000000-|71000000-|example\.com/)
  // Signed-in visitors see the same page; directory privacy does not affect an explicit link.
  expect(await backend.as(visitor).rpc('get_public_schedule_share', { p_token: token })).toEqual(expected)
  await backend.inspect('share links', SHARE_LINKS)
  const events = await backend.inspect<{ event_type: string }>('event log', EVENT_LOG)
  expect(events.map((event) => event.event_type)).toEqual(['account_created', 'account_created', 'share_link_created'])

  for (const privacy of ['private', 'school'] as const) {
    await setPrivacy(backend, owner.id, privacy)
    expect(await backend.anon.rpc('get_public_schedule_share', { p_token: token })).toEqual(expected)
  }
})

scenario('every unavailable share returns the same generic response', async (backend) => {
  const owner = await backend.user({ name: 'Share Owner' })
  const admin = await backend.user({ admin: true })
  const biology = await sharedClass(backend, { course: 'Preview Biology', teacher: 'Darwin', slots: [['A', 2]] }, [owner.id])
  await backend.as(owner).rpc<string>('get_or_create_schedule_share')
  await pinShareToken(backend, owner.id, TOKEN)
  const token = TOKEN

  // Unknown token, and a null token.
  expect(await backend.anon.rpc('get_public_schedule_share', { p_token: '99300000-0000-4000-8000-000000000099' })).toEqual(GENERIC)
  expect(await backend.anon.rpc('get_public_schedule_share', { p_token: null })).toEqual(GENERIC)
  // A malformed token is rejected by the uuid parameter type.
  expect((await backend.anon.rpcError('get_public_schedule_share', { p_token: 'not-a-token' })).code).toBe('22P02')

  // Disabled link; asking for the link again re-enables it with the same token and logs nothing new.
  await setLinkEnabled(backend, owner.id, false)
  expect(await backend.anon.rpc('get_public_schedule_share', { p_token: token })).toEqual(GENERIC)
  expect(await backend.as(owner).rpc('get_or_create_schedule_share')).toBe(token)
  expect(await backend.anon.rpc('get_public_schedule_share', { p_token: token })).toMatchObject({ available: true })

  // No active enrollment left.
  await setEnrollmentsActive(backend, owner.id, false)
  expect(await backend.anon.rpc('get_public_schedule_share', { p_token: token })).toEqual(GENERIC)
  await setEnrollmentsActive(backend, owner.id, true)

  // An active enrollment only in archived sections: the link is available with an empty schedule.
  await setClassStatus(backend, biology.classId, 'archived')
  expect(await backend.anon.rpc('get_public_schedule_share', { p_token: token })).toEqual({ available: true, owner_name: 'Share Owner', schedule: [] })
  await setClassStatus(backend, biology.classId, 'active')

  // Suspended owner.
  await exec(
    backend,
    `update private.account_moderation set suspended_at = now(), suspended_by = $2, suspension_reason = 'Preview privacy test' where user_id = $1`,
    `update account_moderation set suspended_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), suspended_by = ?, suspension_reason = 'Preview privacy test' where user_id = ?`,
    backend.kind === 'oracle' ? [owner.id, admin.id] : [admin.id, owner.id],
  )
  expect(await backend.anon.rpc('get_public_schedule_share', { p_token: token })).toEqual(GENERIC)
  // A suspended owner cannot create or re-enable a link either.
  expect(await backend.as(owner).rpcError('get_or_create_schedule_share')).toMatchObject({ code: '42501', message: 'active_account_required' })

  // Deleted owner.
  await exec(
    backend,
    'update private.account_moderation set suspended_at = null, suspension_reason = null, deleted_at = now() where user_id = $1',
    `update account_moderation set suspended_at = null, suspension_reason = null, deleted_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') where user_id = ?`,
    [owner.id],
  )
  expect(await backend.anon.rpc('get_public_schedule_share', { p_token: token })).toEqual(GENERIC)
  expect(await backend.as(admin).rpc('get_public_schedule_share', { p_token: token })).toEqual(GENERIC)

  await backend.inspect('share links', SHARE_LINKS)
})

scenario('an owner can turn their own share link off, and back on with the same token', async (backend) => {
  const owner = await backend.user({ name: 'Share Owner' })
  const other = await backend.user({ name: 'Other Student' })
  const suspended = await backend.user({ name: 'Suspended Student' })
  await sharedClass(backend, { course: 'Preview Biology', teacher: 'Darwin', slots: [['A', 2]] }, [owner.id, other.id, suspended.id])
  const token = await backend.as(owner).rpc<string>('get_or_create_schedule_share', {}, { compare: false })
  const otherToken = await backend.as(other).rpc<string>('get_or_create_schedule_share', {}, { compare: false })
  const suspendedToken = await backend.as(suspended).rpc<string>('get_or_create_schedule_share', {}, { compare: false })
  await exec(
    backend,
    // Arranged without the suspension event, which only the original's trigger would log for raw SQL.
    `with suppressed as (select set_config('app.suppress_event_logs', 'on', true))
     update private.account_moderation set suspended_at = now(), suspension_reason = 'Spam' from suppressed where user_id = $1`,
    `update account_moderation set suspended_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), suspension_reason = 'Spam' where user_id = ?`,
    [suspended.id],
  )

  expect(await backend.as(owner).rpc('revoke_schedule_share')).toBeNull()
  expect(await backend.anon.rpc('get_public_schedule_share', { p_token: token })).toEqual(GENERIC)
  // Only the caller's own link is affected.
  expect(await backend.anon.rpc('get_public_schedule_share', { p_token: otherToken })).toMatchObject({ available: true })
  // Revoking twice is harmless and logs once.
  await backend.as(owner).rpc('revoke_schedule_share')
  // A suspended account changes nothing (its link is unavailable anyway while suspended).
  expect(await backend.as(suspended).rpc('revoke_schedule_share')).toBeNull()
  // Signed-out callers cannot.
  expect((await backend.anon.rpcError('revoke_schedule_share')).code).toBe('42501')

  const links = await backend.inspect<{ owner_id: string; enabled: number | boolean }>('share links', {
    pg: 'select owner_id, enabled::int as enabled from public.schedule_share_links order by owner_id',
    sqlite: 'select owner_id, enabled from schedule_share_links order by owner_id',
  })
  expect(links).toEqual([
    { owner_id: owner.id, enabled: 0 },
    { owner_id: other.id, enabled: 1 },
    { owner_id: suspended.id, enabled: 1 },
  ])
  const events = await backend.inspect<{ event_type: string; actor_user_id: string | null }>('event log', EVENT_LOG)
  expect(events.filter((event) => event.event_type === 'share_link_revoked')).toMatchObject([{ actor_user_id: owner.id, subject_user_id: owner.id, target_type: 'schedule_share_link' }])

  // Turning it back on keeps the token.
  expect(await backend.as(owner).rpc('get_or_create_schedule_share', {}, { compare: false })).toBe(token)
  expect(await backend.anon.rpc('get_public_schedule_share', { p_token: token })).toMatchObject({ available: true })
  expect(suspendedToken).not.toBe(token)
})

scenario('only signed-in students can create links and count share presses', async (backend) => {
  const student = await backend.user()
  const suspended = await backend.user({ suspended: 'Spam' })

  expect((await backend.anon.rpcError('get_or_create_schedule_share')).code).toBe('42501')
  expect((await backend.anon.rpcError('record_share_button_pressed')).code).toBe('42501')
  expect(await backend.as(suspended).rpcError('record_share_button_pressed')).toMatchObject({ code: '42501', message: 'active_account_required' })

  expect(await backend.as(student).rpc('record_share_button_pressed')).toBeNull()
  await backend.as(student).rpc('record_share_button_pressed')
  const metrics = await backend.inspect<{ share_button_press_count: number }>('activity metrics', {
    pg: 'select user_id, share_button_press_count::int as share_button_press_count, schedule_import_count::int as schedule_import_count from private.user_activity_metrics order by user_id',
    sqlite: 'select user_id, share_button_press_count, schedule_import_count from user_activity_metrics order by user_id',
  })
  expect(metrics).toEqual([{ user_id: student.id, share_button_press_count: 2, schedule_import_count: 0 }])
})

scenario('the Why ScheduleShare page flag is public and follows the administrator setting', async (backend) => {
  const student = await backend.user()
  const admin = await backend.user({ admin: true })

  expect(await backend.anon.rpc('get_why_scheduleshare_enabled')).toBe(true)
  expect(await backend.as(student).rpc('get_why_scheduleshare_enabled')).toBe(true)
  await backend.as(admin).rpc('admin_update_club_prompt_settings', { p_enabled: true, p_delay_seconds: 180, p_why_scheduleshare_enabled: false })
  expect(await backend.anon.rpc('get_why_scheduleshare_enabled')).toBe(false)
  expect(await backend.as(student).rpc('get_why_scheduleshare_enabled')).toBe(false)
})

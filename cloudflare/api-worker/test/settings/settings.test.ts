import { expect } from 'vitest'
import { scenario } from '../support/scenario'
import { daysAgo, enroll, addClass, quietly, setClassStatus, type Slot } from '../sharing/fixtures'

const AUDIT_LOG = {
  pg: `select administrator_id, action_type, target_type, target_id, before_values, after_values, reason from public.audit_logs order by created_at`,
  sqlite: `select administrator_id, action_type, target_type, target_id, before_values, after_values, reason from audit_logs order by created_at`,
}

const ADMIN_EVENTS = {
  pg: `select event_type, log_category, actor_user_id, target_type, target_id, result, metadata from public.event_logs where log_category = 'admin' order by created_at`,
  sqlite: `select event_type, log_category, actor_user_id, target_type, target_id, result, metadata from event_logs where log_category = 'admin' order by created_at`,
}

scenario('club invitation settings: students read, administrators change with audit', async (backend) => {
  const student = await backend.user({ name: 'Club Student', privacy: 'school' })
  const admin = await backend.user({ name: 'Club Admin', admin: true, grade: 12 })
  const suspendedAdmin = await backend.user({ admin: true, suspended: 'Paused' })

  expect(await backend.as(student).rpc('get_club_prompt_settings')).toEqual([{ enabled: true, delay_seconds: 180 }])
  // Even a suspended account could read it: the original checked no account state.
  expect(await backend.as(suspendedAdmin).rpc('get_club_prompt_settings')).toEqual([{ enabled: true, delay_seconds: 180 }])
  expect((await backend.anon.rpcError('get_club_prompt_settings')).code).toBe('42501')

  expect(await backend.as(student).rpcError('admin_get_club_prompt_settings')).toMatchObject({ code: '42501', message: 'administrator_access_required' })
  expect(await backend.as(student).rpcError('admin_update_club_prompt_settings', { p_enabled: false, p_delay_seconds: 600, p_why_scheduleshare_enabled: false }))
    .toMatchObject({ code: '42501', message: 'administrator_access_required' })
  expect(await backend.as(suspendedAdmin).rpcError('admin_get_club_prompt_settings')).toMatchObject({ code: '42501', message: 'administrator_access_required' })
  expect((await backend.anon.rpcError('admin_update_club_prompt_settings', { p_enabled: false, p_delay_seconds: 600, p_why_scheduleshare_enabled: false })).code).toBe('42501')
  expect((await backend.anon.rpcError('admin_get_club_prompt_settings')).code).toBe('42501')

  expect(await backend.as(admin).rpc('admin_update_club_prompt_settings', { p_enabled: false, p_delay_seconds: 600, p_why_scheduleshare_enabled: false })).toBeNull()
  for (const delay of [5, 29, 3601, null]) {
    expect(await backend.as(admin).rpcError('admin_update_club_prompt_settings', { p_enabled: true, p_delay_seconds: delay, p_why_scheduleshare_enabled: true }))
      .toMatchObject({ code: '22023', message: 'invalid_club_prompt_delay' })
  }
  expect(await backend.as(admin).rpcError('admin_update_club_prompt_settings', { p_enabled: true, p_delay_seconds: 60, p_why_scheduleshare_enabled: null }))
    .toMatchObject({ code: '22023', message: 'invalid_why_scheduleshare_visibility' })
  // A NULL toggle is not validated by the function and fails the column constraint.
  expect((await backend.as(admin).rpcError('admin_update_club_prompt_settings', { p_enabled: null, p_delay_seconds: 60, p_why_scheduleshare_enabled: true })).code).toBe('23502')
  expect((await backend.as(admin).rpcError('admin_update_club_prompt_settings', { p_enabled: 'maybe', p_delay_seconds: 60, p_why_scheduleshare_enabled: true })).code).toBe('22P02')

  const adminView = await backend.as(admin).rpc<Record<string, unknown>[]>('admin_get_club_prompt_settings')
  expect(adminView).toMatchObject([{ enabled: false, delay_seconds: 600, why_scheduleshare_enabled: false }])
  expect(await backend.as(student).rpc('get_club_prompt_settings')).toEqual([{ enabled: false, delay_seconds: 600 }])
  // Boundaries are inclusive.
  await backend.as(admin).rpc('admin_update_club_prompt_settings', { p_enabled: true, p_delay_seconds: 30, p_why_scheduleshare_enabled: true })
  await backend.as(admin).rpc('admin_update_club_prompt_settings', { p_enabled: true, p_delay_seconds: 3600, p_why_scheduleshare_enabled: true })

  await backend.inspect('settings row', {
    pg: `select enabled::int as enabled, delay_seconds, why_scheduleshare_enabled::int as why_scheduleshare_enabled, updated_by from private.club_prompt_settings`,
    sqlite: `select enabled, delay_seconds, why_scheduleshare_enabled, updated_by from club_prompt_settings`,
  })
  const audits = await backend.inspect<{ action_type: string; after_values: Record<string, unknown> }>('audit log', AUDIT_LOG)
  expect(audits.map((audit) => audit.action_type)).toEqual(['club_prompt_settings_changed', 'club_prompt_settings_changed', 'club_prompt_settings_changed'])
  expect(audits[0].after_values).toMatchObject({ singleton: true, enabled: false, delay_seconds: 600, why_scheduleshare_enabled: false, updated_by: admin.id })
  await backend.inspect('admin events', ADMIN_EVENTS)
})

scenario('homepage layout: public read, administrator change with audit', async (backend) => {
  const student = await backend.user({ name: 'Layout Student', privacy: 'school', grade: 11 })
  const admin = await backend.user({ name: 'Layout Admin', admin: true, grade: 12 })

  expect(await backend.anon.rpc('get_homepage_layout')).toBe('balanced')
  expect(await backend.as(student).rpc('get_homepage_layout')).toBe('balanced')
  expect(await backend.as(student).rpcError('admin_get_homepage_layout')).toMatchObject({ code: '42501', message: 'administrator_access_required' })
  expect(await backend.as(student).rpcError('admin_update_homepage_layout', { p_layout: 'bell_schedule' })).toMatchObject({ code: '42501', message: 'administrator_access_required' })
  expect((await backend.anon.rpcError('admin_update_homepage_layout', { p_layout: 'bell_schedule' })).code).toBe('42501')
  expect((await backend.anon.rpcError('admin_get_homepage_layout')).code).toBe('42501')

  expect(await backend.as(admin).rpc('admin_update_homepage_layout', { p_layout: 'bell_schedule' })).toBeNull()
  for (const layout of ['dashboard', 'Balanced', null]) {
    expect(await backend.as(admin).rpcError('admin_update_homepage_layout', { p_layout: layout })).toMatchObject({ code: '22023', message: 'invalid_homepage_layout' })
  }
  expect(await backend.as(admin).rpc('admin_get_homepage_layout')).toMatchObject([{ layout: 'bell_schedule' }])
  expect(await backend.anon.rpc('get_homepage_layout')).toBe('bell_schedule')
  expect(await backend.as(student).rpc('get_homepage_layout')).toBe('bell_schedule')

  await backend.inspect('layout row', {
    pg: `select layout, updated_by from private.homepage_layout_settings`,
    sqlite: `select layout, updated_by from homepage_layout_settings`,
  })
  const audits = await backend.inspect<{ administrator_id: string; before_values: unknown; after_values: unknown }>('audit log', AUDIT_LOG)
  expect(audits).toHaveLength(1)
  expect(audits[0]).toMatchObject({
    administrator_id: admin.id,
    before_values: { singleton: true, layout: 'balanced', updated_by: null },
    after_values: { singleton: true, layout: 'bell_schedule', updated_by: admin.id },
  })
  await backend.inspect('admin events', ADMIN_EVENTS)
})

scenario('homepage statistic settings are administrator-only and validated', async (backend) => {
  const student = await backend.user({ grade: 11 })
  const admin = await backend.user({ admin: true, grade: 12 })

  expect(await backend.as(student).rpcError('admin_get_homepage_statistic_settings')).toMatchObject({ code: '42501', message: 'administrator_access_required' })
  expect((await backend.anon.rpcError('admin_get_homepage_statistic_settings')).code).toBe('42501')
  const update = (shown: unknown, key: unknown, minimum: unknown, scope: unknown) => ({ p_shown: shown, p_statistic_key: key, p_minimum_value: minimum, p_activity_scope: scope })
  expect(await backend.as(student).rpcError('admin_update_homepage_statistic_settings', update(true, 'students_joined', 0, 'total')))
    .toMatchObject({ code: '42501', message: 'administrator_access_required' })
  expect((await backend.anon.rpcError('admin_update_homepage_statistic_settings', update(true, 'students_joined', 0, 'total'))).code).toBe('42501')

  // Hidden by default.
  expect(await backend.anon.rpc('get_homepage_statistic')).toEqual([])
  expect(await backend.as(admin).rpc('admin_get_homepage_statistic_settings')).toMatchObject([{ shown: false, statistic_key: 'students_joined', minimum_value: 25, activity_scope: 'total' }])

  expect(await backend.as(admin).rpc('admin_update_homepage_statistic_settings', update(true, 'students_joined', 0, 'total'))).toBeNull()
  expect(await backend.as(admin).rpc('admin_get_homepage_statistic_settings')).toMatchObject([{ shown: true, statistic_key: 'students_joined', minimum_value: 0, activity_scope: 'total' }])

  type Values = [unknown, unknown, unknown, unknown]
  const failures: [Values, string, string][] = [
    [[true, 'manual_number', 0, 'total'], '22023', 'invalid_homepage_statistic'],
    [[true, 'students_joined', 0, 'weekly'], '22023', 'invalid_homepage_activity_scope'],
    [[true, 'students_joined', -1, 'total'], '22023', 'invalid_homepage_minimum'],
    [[true, 'students_joined', 1000000001, 'total'], '22023', 'invalid_homepage_minimum'],
    // The minimum is a bigint: values beyond the integer range reach the range check.
    [[true, 'students_joined', 3000000000, 'total'], '22023', 'invalid_homepage_minimum'],
    // An invalid key is reported before an invalid scope or minimum.
    [[true, 'manual_number', -1, 'weekly'], '22023', 'invalid_homepage_statistic'],
  ]
  for (const [values, code, message] of failures) {
    expect(await backend.as(admin).rpcError('admin_update_homepage_statistic_settings', update(...values))).toMatchObject({ code, message })
  }
  expect((await backend.as(admin).rpcError('admin_update_homepage_statistic_settings', update(true, 'students_joined', 1.5, 'total'))).code).toBe('22P02')
  // NULLs pass the function's checks and fail the column constraints.
  const nulls: Values[] = [[null, 'students_joined', 0, 'total'], [true, null, 0, 'total'], [true, 'students_joined', null, 'total'], [true, 'students_joined', 0, null]]
  for (const values of nulls) {
    expect((await backend.as(admin).rpcError('admin_update_homepage_statistic_settings', update(...values))).code).toBe('23502')
  }
  // Boundary values are accepted.
  await backend.as(admin).rpc('admin_update_homepage_statistic_settings', update(false, 'class_connections', 1000000000, 'recent'))
  await backend.as(admin).rpc('admin_update_homepage_statistic_settings', update(true, 'schedules_uploaded', '7', 'total'))

  const audits = await backend.inspect<{ action_type: string }>('audit log', AUDIT_LOG)
  expect(audits.map((audit) => audit.action_type)).toEqual(Array(3).fill('homepage_statistic_settings_changed'))
  await backend.inspect('admin events', ADMIN_EVENTS)
})

/** Backdates a profile's creation without logging. */
async function backdateProfile(backend: Parameters<typeof quietly>[0], userId: string, createdAt: string): Promise<void> {
  await quietly(
    backend,
    [`update public.profiles set created_at = '${createdAt}'::timestamptz where id = '${userId}'`],
    [`update profiles set created_at = '${createdAt}' where id = '${userId}'`],
  )
}

scenario('homepage statistics count only eligible students', async (backend) => {
  const one = await backend.user()
  const two = await backend.user()
  const three = await backend.user()
  const unfinished = await backend.user({ onboarded: false, grade: null })
  const suspended = await backend.user({ suspended: 'Spam' })
  const old = await backend.user()
  const admin = await backend.user({ admin: true, grade: 12 })
  const update = (key: string, minimum: number, scope: string) => backend.as(admin).rpc('admin_update_homepage_statistic_settings', {
    p_shown: true, p_statistic_key: key, p_minimum_value: minimum, p_activity_scope: scope,
  })
  const statistic = () => backend.anon.rpc<{ statistic_value: number }[]>('get_homepage_statistic')

  const firstPeriod: Slot[] = [['A', 1]]
  const algebra = await addClass(backend, { course: 'Algebra Two', teacher: 'Noether', slots: firstPeriod })
  for (const student of [one, two, three, unfinished, suspended]) await enroll(backend, student.id, algebra, firstPeriod)
  const secondPeriod: Slot[] = [['A', 2]]
  const archived = await addClass(backend, { course: 'Old Latin', teacher: 'Cicero', slots: secondPeriod })
  for (const student of [one, two]) await enroll(backend, student.id, archived, secondPeriod)
  await setClassStatus(backend, archived.classId, 'archived')
  const thirdPeriod: Slot[] = [['A', 3]]
  const physics = await addClass(backend, { course: 'Physics Lab', teacher: 'Newton', slots: thirdPeriod })
  const longAgo = daysAgo(40)
  for (const student of [two, three, old]) await enroll(backend, student.id, physics, thirdPeriod, { createdAt: longAgo, updatedAt: longAgo })
  await enroll(backend, one.id, physics, thirdPeriod, { active: false })
  await backdateProfile(backend, old.id, longAgo)

  // Every profile counts as a joined student, including unfinished and suspended accounts.
  await update('students_joined', 0, 'total')
  expect(await statistic()).toEqual([{ statistic_key: 'students_joined', activity_scope: 'total', statistic_value: 7, statistic_label: 'NA students joined' }])
  await update('students_joined', 0, 'recent')
  expect(await statistic()).toEqual([{ statistic_key: 'students_joined', activity_scope: 'recent', statistic_value: 6, statistic_label: 'NA students joined' }])

  await update('schedules_uploaded', 0, 'total')
  expect(await statistic()).toEqual([{ statistic_key: 'schedules_uploaded', activity_scope: 'total', statistic_value: 4, statistic_label: 'schedules uploaded' }])
  await update('schedules_uploaded', 0, 'recent')
  expect(await backend.as(one).rpc('get_homepage_statistic')).toEqual([{ statistic_key: 'schedules_uploaded', activity_scope: 'recent', statistic_value: 3, statistic_label: 'schedules uploaded' }])

  await update('class_connections', 0, 'total')
  expect(await statistic()).toEqual([{ statistic_key: 'class_connections', activity_scope: 'total', statistic_value: 6, statistic_label: 'class connections found' }])
  await update('class_connections', 0, 'recent')
  expect(await statistic()).toEqual([{ statistic_key: 'class_connections', activity_scope: 'recent', statistic_value: 3, statistic_label: 'class connections found' }])

  // Hidden below the minimum, shown at it.
  await update('class_connections', 4, 'recent')
  expect(await statistic()).toEqual([])
  await update('class_connections', 3, 'recent')
  expect(await statistic()).toHaveLength(1)
  await backend.as(admin).rpc('admin_update_homepage_statistic_settings', { p_shown: false, p_statistic_key: 'class_connections', p_minimum_value: 0, p_activity_scope: 'total' })
  expect(await statistic()).toEqual([])
})

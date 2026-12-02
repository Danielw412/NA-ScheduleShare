import { expect } from 'vitest'
import { scenario } from '../support/scenario'
import { enroll } from '../schedule-engine/fixtures'
import { section, slots } from '../schedule/fixtures'
import { GUEST_KEY, setModelFlag, setSettings } from './support'

/**
 * Admission to a screenshot import, ported from
 * schedule_import_gemini.test.sql and campus_special_courses_and_guest_import.test.sql.
 */

const RATE_LIMITS = {
  pg: 'select user_id, request_count from private.schedule_import_rate_limits order by user_id',
  sqlite: 'select user_id, request_count from schedule_import_rate_limits order by user_id',
}

const GUEST_RATE_LIMITS = {
  pg: 'select guest_key, request_count from private.schedule_import_guest_rate_limits order by guest_key',
  sqlite: 'select guest_key, request_count from schedule_import_guest_rate_limits order by guest_key',
}

const regular = { p_developer_mode: false, p_model_id: null, p_thinking_level: null }

scenario('a student prepares imports until the rate limit', async (backend) => {
  const student = await backend.user()
  await setSettings(backend, 'rate_limit_max', 3)
  const asStudent = backend.as(student)
  const prepared = await asStudent.rpc('schedule_import_prepare', regular)
  expect(prepared).toEqual([{
    user_id: student.id, is_admin: false, bypassed_rate_limit: false, model_id: 'gemini-3.5-flash-lite', thinking_level: 'low', output_token_limit: 4096,
  }])
  // The defaults are the same request.
  await asStudent.rpc('schedule_import_prepare')
  await asStudent.rpc('schedule_import_prepare', { p_developer_mode: false })
  expect(await asStudent.rpcError('schedule_import_prepare', regular)).toEqual({ code: 'P0001', message: 'rate_limit_exceeded' })
  expect(await asStudent.rpcError('schedule_import_prepare', { p_developer_mode: true, p_model_id: null, p_thinking_level: null }))
    .toEqual({ code: '42501', message: 'developer_mode_administrator_required' })
  expect(await asStudent.rpcError('schedule_import_prepare', { p_developer_mode: false, p_model_id: 'gemini-3.5-flash', p_thinking_level: 'high' }))
    .toEqual({ code: '42501', message: 'developer_overrides_not_allowed' })
  expect(await asStudent.rpcError('schedule_import_prepare', { p_developer_mode: false, p_model_id: null, p_thinking_level: 'high' }))
    .toEqual({ code: '42501', message: 'developer_overrides_not_allowed' })
  await backend.inspect('rate limits', RATE_LIMITS)

  expect((await backend.anon.rpcError('schedule_import_prepare', regular)).code).toBe('42501')
  const suspended = await backend.user({ suspended: 'Spam' })
  expect(await backend.as(suspended).rpcError('schedule_import_prepare', regular)).toEqual({ code: '42501', message: 'active_account_required' })
})

scenario('a NULL developer flag is treated as a regular import', async (backend) => {
  const student = await backend.user()
  expect(await backend.as(student).rpc('schedule_import_prepare', { p_developer_mode: null, p_model_id: null, p_thinking_level: null })).toEqual([{
    user_id: student.id, is_admin: false, bypassed_rate_limit: null, model_id: 'gemini-3.5-flash-lite', thinking_level: 'low', output_token_limit: 4096,
  }])
  await backend.inspect('rate limits', RATE_LIMITS)
})

scenario('administrator developer mode overrides the model without consuming the limit', async (backend) => {
  const admin = await backend.user({ admin: true })
  const asAdmin = backend.as(admin)
  expect(await asAdmin.rpc('schedule_import_prepare', { p_developer_mode: true, p_model_id: ' gemini-3.5-flash ', p_thinking_level: ' HIGH ' })).toEqual([{
    user_id: admin.id, is_admin: true, bypassed_rate_limit: true, model_id: 'gemini-3.5-flash', thinking_level: 'high', output_token_limit: 4096,
  }])
  // Blank overrides fall back to the production configuration.
  expect(await asAdmin.rpc('schedule_import_prepare', { p_developer_mode: true, p_model_id: '  ', p_thinking_level: '' })).toEqual([{
    user_id: admin.id, is_admin: true, bypassed_rate_limit: true, model_id: 'gemini-3.5-flash-lite', thinking_level: 'low', output_token_limit: 4096,
  }])
  expect(await asAdmin.rpcError('schedule_import_prepare', { p_developer_mode: true, p_model_id: 'gemini-arbitrary', p_thinking_level: 'low' }))
    .toEqual({ code: '23514', message: 'schedule_import_model_not_enabled' })
  expect(await asAdmin.rpcError('schedule_import_prepare', { p_developer_mode: true, p_model_id: 'gemini-3.5-flash', p_thinking_level: 'extreme' }))
    .toEqual({ code: '23514', message: 'schedule_import_thinking_level_unsupported' })

  await setModelFlag(backend, 'gemini-3.5-flash', 'supports_structured_output', false)
  expect(await asAdmin.rpcError('schedule_import_prepare', { p_developer_mode: true, p_model_id: 'gemini-3.5-flash', p_thinking_level: 'low' }))
    .toEqual({ code: '23514', message: 'schedule_import_model_incompatible' })
  await setModelFlag(backend, 'gemini-3.5-flash', 'supports_structured_output', true)
  await setModelFlag(backend, 'gemini-3.5-flash', 'enabled', false)
  expect(await asAdmin.rpcError('schedule_import_prepare', { p_developer_mode: true, p_model_id: 'gemini-3.5-flash', p_thinking_level: 'low' }))
    .toEqual({ code: '23514', message: 'schedule_import_model_not_enabled' })

  await backend.sql({
    pg: `update private.schedule_import_models set max_output_tokens = 1024 where model_id = 'gemini-3.1-flash-lite'`,
    sqlite: `update schedule_import_models set max_output_tokens = 1024 where model_id = 'gemini-3.1-flash-lite'`,
  })
  expect(await asAdmin.rpcError('schedule_import_prepare', { p_developer_mode: true, p_model_id: 'gemini-3.1-flash-lite', p_thinking_level: null }))
    .toEqual({ code: '23514', message: 'schedule_import_output_limit_unsupported' })
  await backend.inspect('rate limits', RATE_LIMITS)
})

scenario('a guest import is admitted per guest key', async (backend) => {
  await setSettings(backend, 'rate_limit_max', 2)
  const other = 'c'.repeat(64)
  const expected = [{ model_id: 'gemini-3.5-flash-lite', thinking_level: 'low', output_token_limit: 4096 }]
  expect(await backend.service.rpc('schedule_import_prepare_guest', { p_guest_key: GUEST_KEY })).toEqual(expected)
  expect(await backend.service.rpc('schedule_import_prepare_guest', { p_guest_key: GUEST_KEY })).toEqual(expected)
  expect(await backend.service.rpcError('schedule_import_prepare_guest', { p_guest_key: GUEST_KEY })).toEqual({ code: 'P0001', message: 'rate_limit_exceeded' })
  expect(await backend.service.rpc('schedule_import_prepare_guest', { p_guest_key: other })).toEqual(expected)
  for (const key of [null, 'B'.repeat(64), 'b'.repeat(63), `${'b'.repeat(64)}\n`]) {
    expect(await backend.service.rpcError('schedule_import_prepare_guest', { p_guest_key: key })).toEqual({ code: '23514', message: 'invalid_guest_import_key' })
  }
  await backend.inspect('guest rate limits', GUEST_RATE_LIMITS)

  await setModelFlag(backend, 'gemini-3.5-flash-lite', 'enabled', false)
  expect(await backend.service.rpcError('schedule_import_prepare_guest', { p_guest_key: 'd'.repeat(64) }))
    .toEqual({ code: '23514', message: 'schedule_import_model_not_enabled' })
}, { timeoutMs: 120_000 })

scenario('the service-only import functions are not routed over HTTP', async (backend) => {
  const student = await backend.user()
  for (const [name, args] of [
    ['schedule_import_prepare_guest', { p_guest_key: GUEST_KEY }],
    ['schedule_import_guest_match_count', { p_class_ids: [] }],
    ['record_schedule_import_backend_event', { p_user_id: null, p_import_id: '91000000-0000-4000-8000-000000000001', p_result: 'failed' }],
    ['schedule_import_catalog', {}],
    ['schedule_import_classes', { p_course_name_ids: [] }],
  ] as const) {
    expect((await backend.anon.rpcError(name, args)).code).toBe('PGRST202')
    expect((await backend.as(student).rpcError(name, args)).code).toBe('PGRST202')
  }
}, { only: { backend: 'port', reason: 'the original refused these with 42501 grants; the port does not route internal functions at all' } })

scenario('the guest match count counts distinct active, onboarded students', async (backend) => {
  const organizer = await backend.user()
  const one = await backend.user()
  const two = await backend.user()
  const suspended = await backend.user()
  const fall = await section(backend, organizer, { course: 'creative writing', teacher: 'Poe', term: 'semester_1', slots: slots('A2') })
  const spring = await section(backend, organizer, { course: 'creative writing', teacher: 'Hugo', term: 'semester_2', slots: slots('A2') })
  await enroll(backend, one, fall, 'semester_1')
  await enroll(backend, one, spring, 'semester_2')
  await enroll(backend, two, fall, 'semester_1')
  await enroll(backend, suspended, spring, 'semester_2')
  await backend.sql({
    pg: `update private.account_moderation set suspended_at = now(), suspension_reason = 'Spam' where user_id = $1`,
    sqlite: `update account_moderation set suspended_at = '2026-01-01T00:00:00.000Z', suspension_reason = 'Spam' where user_id = ?`,
  }, [suspended.id])

  expect(await backend.service.rpc('schedule_import_guest_match_count', { p_class_ids: [fall, spring] })).toBe(2)
  expect(await backend.service.rpc('schedule_import_guest_match_count', { p_class_ids: [spring] })).toBe(1)
  expect(await backend.service.rpc('schedule_import_guest_match_count', { p_class_ids: [] })).toBe(0)
  expect(await backend.service.rpc('schedule_import_guest_match_count', { p_class_ids: null })).toBe(0)
  expect(await backend.service.rpc('schedule_import_guest_match_count', { p_class_ids: [null, fall] })).toBe(2)
  await backend.sql({
    pg: 'update public.profiles set onboarding_completed = false where id = $1',
    sqlite: 'update profiles set onboarding_completed = 0 where id = ?',
  }, [two.id])
  expect(await backend.service.rpc('schedule_import_guest_match_count', { p_class_ids: [fall] })).toBe(1)
})

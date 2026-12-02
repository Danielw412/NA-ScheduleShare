import { expect } from 'vitest'
import { scenario } from '../support/scenario'
import { AUDIT, IMPORT_EVENTS, SETTINGS } from './support'

/**
 * The importer configuration an administrator manages, ported from
 * supabase/tests/database/schedule_import_gemini.test.sql, plus every
 * validation branch.
 */

scenario('everyone may read the import dialog settings', async (backend) => {
  const student = await backend.user()
  const expected = [{ progress_bar_duration_ms: 6500, retry_incomplete_results: true }]
  expect(await backend.anon.rpc('get_schedule_import_ui_settings')).toEqual(expected)
  expect(await backend.as(student).rpc('get_schedule_import_ui_settings')).toEqual(expected)
})

scenario('only administrators list the model allowlist', async (backend) => {
  const student = await backend.user()
  const admin = await backend.user({ admin: true })
  expect(await backend.as(student).rpcError('admin_list_schedule_import_models')).toEqual({ code: '42501', message: 'administrator_access_required' })
  expect((await backend.anon.rpcError('admin_list_schedule_import_models')).code).toBe('42501')
  const models = await backend.as(admin).rpc<{ model_id: string; is_active: boolean }[]>('admin_list_schedule_import_models')
  expect(models.map((model) => model.model_id)).toEqual(['gemini-3.1-flash-lite', 'gemini-3.5-flash', 'gemini-3.5-flash-lite'])
  expect(models.filter((model) => model.is_active).map((model) => model.model_id)).toEqual(['gemini-3.5-flash-lite'])
  expect(models[0]).toEqual({
    model_id: 'gemini-3.1-flash-lite', display_name: 'Gemini 3.1 Flash-Lite', enabled: true, supports_image_input: true,
    supports_structured_output: true, supported_thinking_levels: ['minimal', 'low', 'medium', 'high'], max_output_tokens: 65536,
    is_active: false, production_thinking_level: 'low', production_output_token_limit: 4096,
  })
})

scenario('an administrator changes the production model, audited', async (backend) => {
  const student = await backend.user()
  const admin = await backend.user({ admin: true })
  const update = (model: string | null, level: string | null, limit: number | null) =>
    ({ p_model_id: model, p_thinking_level: level, p_output_token_limit: limit })

  expect(await backend.as(student).rpcError('admin_update_schedule_import_settings', update('gemini-3.5-flash', 'medium', 3072)))
    .toEqual({ code: '42501', message: 'administrator_access_required' })
  const asAdmin = backend.as(admin)
  expect(await asAdmin.rpcError('admin_update_schedule_import_settings', update('gemini-arbitrary', 'low', 1024)))
    .toEqual({ code: '23514', message: 'schedule_import_model_not_enabled' })
  expect(await asAdmin.rpcError('admin_update_schedule_import_settings', update(null, 'low', 1024)))
    .toEqual({ code: '23514', message: 'schedule_import_model_not_enabled' })
  expect(await asAdmin.rpcError('admin_update_schedule_import_settings', update('gemini-3.5-flash', 'extreme', 1024)))
    .toEqual({ code: '23514', message: 'schedule_import_thinking_level_unsupported' })
  for (const limit of [255, 8193]) {
    expect(await asAdmin.rpcError('admin_update_schedule_import_settings', update('gemini-3.5-flash', 'low', limit)))
      .toEqual({ code: '23514', message: 'schedule_import_output_limit_unsupported' })
  }
  // A NULL level or limit passes the checks and fails on the NOT NULL column.
  expect((await asAdmin.rpcError('admin_update_schedule_import_settings', update('gemini-3.5-flash', null, 1024))).code).toBe('23502')
  expect((await asAdmin.rpcError('admin_update_schedule_import_settings', update('gemini-3.5-flash', 'low', null))).code).toBe('23502')

  await backend.sql({
    pg: `update private.schedule_import_models set max_output_tokens = 2048 where model_id = 'gemini-3.1-flash-lite'`,
    sqlite: `update schedule_import_models set max_output_tokens = 2048 where model_id = 'gemini-3.1-flash-lite'`,
  })
  expect(await asAdmin.rpcError('admin_update_schedule_import_settings', update('gemini-3.1-flash-lite', 'low', 4096)))
    .toEqual({ code: '23514', message: 'schedule_import_output_limit_unsupported' })
  await backend.sql({
    pg: `update private.schedule_import_models set supports_image_input = false where model_id = 'gemini-3.1-flash-lite'`,
    sqlite: `update schedule_import_models set supports_image_input = 0 where model_id = 'gemini-3.1-flash-lite'`,
  })
  expect(await asAdmin.rpcError('admin_update_schedule_import_settings', update('gemini-3.1-flash-lite', 'low', 1024)))
    .toEqual({ code: '23514', message: 'schedule_import_model_incompatible' })

  // Model ids are trimmed and levels folded to lower case.
  expect(await asAdmin.rpc('admin_update_schedule_import_settings', update('  gemini-3.5-flash  ', '  MEDIUM ', 3072))).toBeNull()
  const models = await asAdmin.rpc<{ model_id: string; is_active: boolean; production_thinking_level: string }[]>('admin_list_schedule_import_models')
  expect(models.find((model) => model.is_active)).toMatchObject({ model_id: 'gemini-3.5-flash', production_thinking_level: 'medium' })
  await backend.inspect('settings', SETTINGS)
  const audit = await backend.inspect<{ action_type: string; target_id: string }>('audit', AUDIT)
  expect(audit.map((row) => [row.action_type, row.target_id])).toEqual([['schedule_import_model_configuration_changed', 'gemini-3.5-flash']])
  await backend.inspect('events', IMPORT_EVENTS)
})

scenario('an administrator changes the progress bar and retry settings', async (backend) => {
  const student = await backend.user()
  const admin = await backend.user({ admin: true })
  expect(await backend.as(student).rpcError('admin_update_schedule_import_progress_duration', { p_progress_bar_duration_ms: 5000 }))
    .toEqual({ code: '42501', message: 'administrator_access_required' })
  expect(await backend.as(student).rpcError('admin_update_schedule_import_retry_setting', { p_retry_incomplete_results: false }))
    .toEqual({ code: '42501', message: 'administrator_access_required' })

  const asAdmin = backend.as(admin)
  for (const duration of [999, 30001]) {
    expect(await asAdmin.rpcError('admin_update_schedule_import_progress_duration', { p_progress_bar_duration_ms: duration }))
      .toEqual({ code: '23514', message: 'schedule_import_progress_duration_invalid' })
  }
  expect((await asAdmin.rpcError('admin_update_schedule_import_progress_duration', { p_progress_bar_duration_ms: null })).code).toBe('23502')
  expect((await asAdmin.rpcError('admin_update_schedule_import_retry_setting', { p_retry_incomplete_results: null })).code).toBe('23502')

  expect(await asAdmin.rpc('admin_update_schedule_import_progress_duration', { p_progress_bar_duration_ms: 12000 })).toBeNull()
  expect(await asAdmin.rpc('admin_update_schedule_import_retry_setting', { p_retry_incomplete_results: false })).toBeNull()
  expect(await backend.anon.rpc('get_schedule_import_ui_settings')).toEqual([{ progress_bar_duration_ms: 12000, retry_incomplete_results: false }])
  await backend.inspect('settings', SETTINGS)
  await backend.inspect('audit', AUDIT)
  await backend.inspect('events', IMPORT_EVENTS)
})

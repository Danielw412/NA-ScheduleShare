import { expect } from 'vitest'
import { scenario } from '../support/scenario'
import { AUDIT, IMPORT_EVENTS } from './support'

/**
 * Developer-mode diagnostic logs, ported from schedule_import_gemini.test.sql,
 * plus every validation branch of `record_schedule_import_diagnostic`.
 */

const IMAGE = [{ index: 1, mime_type: 'image/png', byte_size: 1234 }]

function diagnostic(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    p_status: 'success',
    p_model_id: 'gemini-3.5-flash',
    p_thinking_level: 'medium',
    p_output_token_limit: 3072,
    p_prompt: 'exact safe prompt',
    p_raw_output: '{"schedule":true,"rows":[]}',
    p_parsed_output: { schedule: true, rows: [] },
    p_validation_errors: [],
    p_provider_error: null,
    p_timing_ms: 125,
    p_image_metadata: IMAGE,
    ...overrides,
  }
}

// raw_output is text that may look like JSON; the prefix keeps the port harness from parsing it as a JSON column.
const LOGS = {
  pg: `select administrator_id, status, model_id, thinking_level, output_token_limit, prompt, 'text:' || raw_output as raw_output, parsed_output, validation_errors,
              provider_error, timing_ms, image_metadata, (expires_at > created_at)::int as expires_later
       from private.schedule_import_diagnostic_logs order by prompt`,
  sqlite: `select administrator_id, status, model_id, thinking_level, output_token_limit, prompt, 'text:' || raw_output as raw_output, parsed_output, validation_errors,
                  provider_error, timing_ms, image_metadata, (expires_at > created_at) as expires_later
           from schedule_import_diagnostic_logs order by prompt`,
}

scenario('diagnostics are validated before they are stored', async (backend) => {
  const student = await backend.user()
  const admin = await backend.user({ admin: true })
  expect(await backend.as(student).rpcError('record_schedule_import_diagnostic', diagnostic())).toEqual({ code: '42501', message: 'administrator_access_required' })
  expect((await backend.anon.rpcError('record_schedule_import_diagnostic', diagnostic())).code).toBe('42501')

  const asAdmin = backend.as(admin)
  const fails = async (overrides: Record<string, unknown>, message: string) => {
    expect(await asAdmin.rpcError('record_schedule_import_diagnostic', diagnostic(overrides))).toEqual({ code: '23514', message })
  }
  await fails({ p_status: 'pending' }, 'invalid_diagnostic_status')
  await fails({ p_model_id: 'gemini-arbitrary' }, 'invalid_diagnostic_model_configuration')
  await fails({ p_model_id: null }, 'invalid_diagnostic_model_configuration')
  await fails({ p_thinking_level: 'extreme' }, 'invalid_diagnostic_model_configuration')
  await fails({ p_thinking_level: null }, 'invalid_diagnostic_model_configuration')
  await fails({ p_output_token_limit: 255 }, 'invalid_diagnostic_model_configuration')
  await fails({ p_output_token_limit: 8193 }, 'invalid_diagnostic_model_configuration')
  await fails({ p_validation_errors: { error: 'x' } }, 'invalid_diagnostic_metadata')
  await fails({ p_image_metadata: { index: 1 } }, 'invalid_diagnostic_metadata')
  await fails({ p_prompt: 'x'.repeat(20001) }, 'diagnostic_payload_too_large')
  await fails({ p_raw_output: 'x'.repeat(200001) }, 'diagnostic_payload_too_large')
  await fails({ p_timing_ms: -1 }, 'diagnostic_payload_too_large')
  await fails({ p_provider_error: { authorization: 'Bearer stolen-token' } }, 'sensitive_diagnostic_payload_rejected')
  await fails({ p_prompt: 'Use AUTHORIZATION : header' }, 'sensitive_diagnostic_payload_rejected')
  await fails({ p_raw_output: 'see data:image/png;base64,AAAA' }, 'sensitive_diagnostic_payload_rejected')
  await fails({ p_parsed_output: { nested: { api_key: 'k' } } }, 'sensitive_diagnostic_payload_rejected')
  await fails({ p_image_metadata: [{ base64: 'AAAA' }] }, 'sensitive_diagnostic_payload_rejected')
  await fails({ p_validation_errors: ['x-goog-api-key leaked'] }, 'sensitive_diagnostic_payload_rejected')
  // A NULL status, prompt or image list passes the checks and fails on the NOT NULL column.
  expect((await asAdmin.rpcError('record_schedule_import_diagnostic', diagnostic({ p_status: null }))).code).toBe('23502')
  expect((await asAdmin.rpcError('record_schedule_import_diagnostic', diagnostic({ p_image_metadata: null }))).code).toBe('23502')
  expect((await asAdmin.rpcError('record_schedule_import_diagnostic', diagnostic({ p_prompt: null }))).code).toBe('23502')
  // An empty prompt fails the length check.
  expect((await asAdmin.rpcError('record_schedule_import_diagnostic', diagnostic({ p_prompt: '' }))).code).toBe('23514')

  // A NULL error list is stored as an empty list; NULL raw output is allowed.
  await asAdmin.rpc('record_schedule_import_diagnostic', diagnostic({ p_validation_errors: null, p_raw_output: null, p_prompt: 'second prompt', p_status: 'validation_error' }))
  await asAdmin.rpc('record_schedule_import_diagnostic', diagnostic())
  await backend.inspect('diagnostic logs', LOGS)
})

scenario('administrators list and delete diagnostics, audited', async (backend) => {
  const student = await backend.user()
  const admin = await backend.user({ admin: true })
  const asAdmin = backend.as(admin)
  const id = await asAdmin.rpc<string>('record_schedule_import_diagnostic', diagnostic())
  await asAdmin.rpc('record_schedule_import_diagnostic', diagnostic({ p_prompt: 'provider failure', p_status: 'provider_error', p_provider_error: { code: 503 } }))
  await backend.sql({
    pg: `insert into private.schedule_import_diagnostic_logs (administrator_id, status, model_id, thinking_level, output_token_limit,
           prompt, validation_errors, timing_ms, image_metadata, created_at, expires_at)
         values ($1, 'success', 'gemini-3.5-flash', 'medium', 3072, 'expired prompt', '[]'::jsonb, 1, '[]'::jsonb,
           clock_timestamp() - interval '2 hours', clock_timestamp() - interval '1 hour')`,
    sqlite: `insert into schedule_import_diagnostic_logs (id, administrator_id, status, model_id, thinking_level, output_token_limit,
           prompt, validation_errors, timing_ms, image_metadata, created_at, expires_at)
         values ('95000000-0000-4000-8000-000000000001', ?, 'success', 'gemini-3.5-flash', 'medium', 3072, 'expired prompt', '[]', 1, '[]',
           strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-2 hours'), strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-1 hours'))`,
  }, [admin.id])

  expect(await backend.as(student).rpcError('admin_list_schedule_import_diagnostics')).toEqual({ code: '42501', message: 'administrator_access_required' })
  expect(await backend.as(student).rpcError('admin_delete_schedule_import_diagnostic', { p_diagnostic_id: id }))
    .toEqual({ code: '42501', message: 'administrator_access_required' })

  const listed = await asAdmin.rpc<{ diagnostic_id: string; prompt: string }[]>('admin_list_schedule_import_diagnostics')
  expect(listed.map((row) => row.prompt)).toEqual(['provider failure', 'exact safe prompt'])
  expect(listed[1]).toMatchObject({ diagnostic_id: id, raw_output: '{"schedule":true,"rows":[]}', parsed_output: { schedule: true, rows: [] }, image_metadata: IMAGE })

  expect(await asAdmin.rpc('admin_delete_schedule_import_diagnostic', { p_diagnostic_id: id })).toBeNull()
  expect(await asAdmin.rpcError('admin_delete_schedule_import_diagnostic', { p_diagnostic_id: id })).toEqual({ code: 'P0002', message: 'schedule_import_diagnostic_not_found' })
  expect(await asAdmin.rpcError('admin_delete_schedule_import_diagnostic', { p_diagnostic_id: null })).toEqual({ code: 'P0002', message: 'schedule_import_diagnostic_not_found' })
  expect((await asAdmin.rpc<unknown[]>('admin_list_schedule_import_diagnostics')).length).toBe(1)
  await backend.inspect('diagnostic logs', LOGS)
  const audit = await backend.inspect<{ action_type: string }>('audit', AUDIT)
  expect(audit.map((row) => row.action_type)).toEqual([
    'schedule_import_diagnostic_logs_accessed', 'schedule_import_diagnostic_log_deleted', 'schedule_import_diagnostic_logs_accessed',
  ])
  await backend.inspect('events', IMPORT_EVENTS)
})

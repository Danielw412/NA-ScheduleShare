import { expect } from 'vitest'
import { scenario } from '../support/scenario'
import { ADMIN_EVENTS, SCHEDULE, SCHOOL_DAYS, type AdminDay, type BellSchedule } from './helpers'

// Port of the administrator assertions in supabase/tests/database/bell_schedule_countdown.test.sql,
// extended to every validation branch, the block trigger, and the audit trail.

const BLOCKS_OF = {
  pg: `select "position", block_kind, label, period_number, start_time::text as start_time, end_time::text as end_time
       from private.bell_schedule_blocks where schedule_id = $1 order by "position"`,
  sqlite: `select "position", block_kind, label, period_number, start_time, end_time
           from bell_schedule_blocks where schedule_id = ? order by "position"`,
}

function schedulePayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schedule_key: 'custom_test',
    display_name: 'Custom Test',
    campus_scope: 'BOTH',
    warning_time: '08:00',
    blocks: [
      { label: 'Period 1', period_number: 1, start_time: '08:05', end_time: '08:45' },
      { label: 'Assembly', period_number: null, start_time: '08:45', end_time: '09:00' },
    ],
    ...overrides,
  }
}

const VALID_SETTINGS = {
  school_year_start: '2026-08-18',
  semester_2_start: '2027-01-12',
  school_year_end: '2027-05-28',
  default_schedule_id: SCHEDULE.regular,
  sync_enabled: true,
  sync_time: '07:15',
  newsletter_document_url: 'https://docs.google.com/document/d/abc_DEF-123/edit',
}

scenario('only active administrators reach the bell-schedule admin functions', async (backend) => {
  const student = await backend.user()
  const suspendedAdmin = await backend.user({ admin: true, suspended: 'Compromised' })
  const calls: [string, Record<string, unknown>][] = [
    ['admin_list_bell_schedules', {}],
    ['admin_save_bell_schedule', { p_schedule: schedulePayload() }],
    ['admin_archive_bell_schedule', { p_schedule_id: SCHEDULE.halfDay }],
    ['admin_get_bell_schedule_settings', {}],
    ['admin_update_bell_schedule_settings', { p_settings: VALID_SETTINGS }],
    ['admin_list_school_days', { p_start_date: '2026-08-24', p_days: 1 }],
    ['admin_bulk_assign_school_days', { p_dates: ['2026-08-24'], p_campuses: ['NAI'], p_day_type: 'A', p_no_school: false, p_schedule_id: SCHEDULE.regular }],
    ['admin_clear_school_day_overrides', { p_dates: ['2026-08-24'], p_campuses: ['NAI'] }],
    ['admin_unlock_school_day_overrides', { p_dates: ['2026-08-24'], p_campuses: ['NAI'] }],
    ['admin_list_bell_schedule_sync_runs', { p_limit: 5 }],
  ]
  for (const [name, args] of calls) {
    expect(await backend.as(student).rpcError(name, args)).toEqual({ code: '42501', message: 'administrator_access_required' })
    expect(await backend.as(suspendedAdmin).rpcError(name, args)).toEqual({ code: '42501', message: 'administrator_access_required' })
    expect((await backend.anon.rpcError(name, args)).code).toBe('42501')
  }
  // The administrator check runs before argument validation.
  expect(await backend.as(student).rpcError('admin_list_school_days', { p_start_date: '2026-08-24', p_days: 99 }))
    .toEqual({ code: '42501', message: 'administrator_access_required' })
  const events = await backend.inspect('admin events', ADMIN_EVENTS)
  expect(events).toEqual([])
})

scenario('administrators create, list, update and archive bell schedules', async (backend) => {
  const admin = await backend.user({ admin: true })
  const as = backend.as(admin)

  const builtins = await as.rpc<BellSchedule[]>('admin_list_bell_schedules')
  expect(builtins).toHaveLength(10)
  expect(builtins.every((schedule) => schedule.is_builtin)).toBe(true)
  expect(builtins[0].blocks.length).toBeGreaterThan(0)

  // The block trigger rejects overlapping blocks and blocks whose times run against their order; nothing is saved.
  expect(await as.rpcError('admin_save_bell_schedule', { p_schedule: schedulePayload({
    schedule_key: 'overlap_test',
    blocks: [
      { label: 'Period 1', period_number: 1, start_time: '07:28', end_time: '08:08' },
      { label: 'Period 2', period_number: 2, start_time: '08:00', end_time: '08:40' },
    ],
  }) })).toEqual({ code: '23514', message: 'bell_schedule_blocks_overlap' })
  expect(await as.rpcError('admin_save_bell_schedule', { p_schedule: schedulePayload({
    schedule_key: 'order_test',
    blocks: [
      { label: 'Period 1', period_number: 1, start_time: '09:00', end_time: '09:40' },
      { label: 'Period 2', period_number: 2, start_time: '08:00', end_time: '08:40' },
    ],
  }) })).toEqual({ code: '23514', message: 'bell_schedule_blocks_out_of_order' })
  // Touching blocks do not overlap.
  const customId = await as.rpc<string>('admin_save_bell_schedule', { p_schedule: schedulePayload() })
  await backend.inspect('custom blocks', BLOCKS_OF, [customId])

  // Names sort after the built-ins; the second custom schedule exercises collation and defaults.
  const secondId = await as.rpc<string>('admin_save_bell_schedule', { p_schedule: {
    schedule_key: '  Second_Custom ',
    display_name: '  alpha custom  ',
    campus_scope: ' nash ',
    warning_time: '',
    blocks: [
      { period_number: 3, start_time: ' 10:00 ', end_time: '10:40' },
      { period_number: '', label: ' Lunch ', start_time: '10:40', end_time: '11:10' },
      { period_number: '4', start_time: '11:10', end_time: '11:50' },
    ],
  } })
  await backend.inspect('second custom blocks', BLOCKS_OF, [secondId])
  const listed = await as.rpc<BellSchedule[]>('admin_list_bell_schedules')
  expect(listed).toHaveLength(12)
  expect(listed.slice(10).map((schedule) => schedule.schedule_key).sort()).toEqual(['custom_test', 'second_custom'])
  const second = listed.find((schedule) => schedule.id === secondId) as BellSchedule
  expect(second).toMatchObject({ display_name: 'alpha custom', campus_scope: 'NASH', warning_time: null, is_builtin: false })
  expect(second.blocks.map((block) => block.label)).toEqual(['Period 3', 'Lunch', 'Period 4'])

  // A schedule without a `blocks` key passes validation (the check is NULL) and is saved with no blocks.
  const emptyId = await as.rpc<string>('admin_save_bell_schedule', { p_schedule: { schedule_key: 'no_blocks', display_name: 'No Blocks' } })
  const empty = (await as.rpc<BellSchedule[]>('admin_list_bell_schedules')).find((schedule) => schedule.id === emptyId) as BellSchedule
  expect(empty).toMatchObject({ campus_scope: 'BOTH', blocks: [] })

  // Validation errors, in the order the original checks them.
  const invalid: [Record<string, unknown> | null, string, string][] = [
    [schedulePayload({ display_name: '   ' }), '22023', 'invalid_bell_schedule_name'],
    [schedulePayload({ display_name: 'x'.repeat(101) }), '22023', 'invalid_bell_schedule_name'],
    [schedulePayload({ campus_scope: 'EVERYWHERE' }), '22023', 'invalid_bell_schedule_campus'],
    [schedulePayload({ warning_time: '7:24' }), '22023', 'invalid_warning_time'],
    [schedulePayload({ warning_time: '24:00' }), '22023', 'invalid_warning_time'],
    [schedulePayload({ blocks: [] }), '22023', 'invalid_bell_schedule_blocks'],
    [schedulePayload({ blocks: { label: 'Period 1' } }), '22023', 'invalid_bell_schedule_blocks'],
    [schedulePayload({ blocks: Array.from({ length: 31 }, (_, index) => ({ label: `Block ${index}`, start_time: '08:00', end_time: '08:01' })) }), '22023', 'invalid_bell_schedule_blocks'],
    [schedulePayload({ schedule_key: 'a' }), '22023', 'invalid_bell_schedule_key'],
    [schedulePayload({ schedule_key: 'bad-key' }), '22023', 'invalid_bell_schedule_key'],
    [schedulePayload({ schedule_key: 'fresh_key', blocks: [{ label: 'Period 1', period_number: 1, start_time: '7:28', end_time: '08:08' }] }), '22023', 'invalid_bell_schedule_time'],
    [schedulePayload({ schedule_key: 'fresh_key', blocks: [{ label: 'Period 1', period_number: '1.5', start_time: '07:28', end_time: '08:08' }] }), '22P02', 'invalid input syntax for type integer: "1.5"'],
    [schedulePayload({ schedule_key: 'fresh_key', blocks: [{ label: 'Period 1', period_number: 10, start_time: '07:28', end_time: '08:08' }] }), '23514', '<check>'],
    [schedulePayload({ schedule_key: 'fresh_key', blocks: [{ period_number: null, start_time: '07:28', end_time: '08:08' }] }), '23514', '<check>'],
    [schedulePayload({ schedule_key: 'fresh_key', blocks: [{ label: 'Backwards', period_number: 1, start_time: '09:00', end_time: '08:00' }] }), '23514', '<check>'],
    [schedulePayload({ schedule_key: 'fresh_key', display_name: 'X' }), '23514', '<check>'],
    [schedulePayload({ schedule_key: 'fresh_key', blocks: [
      { label: 'Period 1', period_number: 1, start_time: '07:28', end_time: '08:08' },
      { label: 'Again', period_number: 1, start_time: '08:10', end_time: '08:40' },
    ] }), '23505', '<unique>'],
    [schedulePayload(), '23505', '<unique>'],
    [schedulePayload({ id: 'not-a-uuid' }), '22P02', 'invalid input syntax for type uuid: "not-a-uuid"'],
    [schedulePayload({ id: '00000000-0000-4000-8000-00000000abcd' }), 'P0002', 'bell_schedule_not_found'],
    [null, '22023', 'invalid_bell_schedule_name'],
  ]
  for (const [payload, code, message] of invalid) {
    const failure = await as.rpcError('admin_save_bell_schedule', { p_schedule: payload })
    expect(failure.code).toBe(code)
    if (!message.startsWith('<')) expect(failure.message).toBe(message)
  }

  // Updating replaces the name, warning time and every block; the key is kept.
  await as.rpc('admin_save_bell_schedule', { p_schedule: schedulePayload({
    id: customId,
    schedule_key: 'ignored_on_update',
    display_name: 'Custom Renamed',
    warning_time: null,
    blocks: [{ label: 'Only Block', start_time: '09:00', end_time: '10:00' }],
  }) })
  await backend.inspect('custom blocks after update', BLOCKS_OF, [customId])
  // A built-in keeps its campus scope.
  await as.rpc('admin_save_bell_schedule', { p_schedule: { id: SCHEDULE.halfDay, display_name: 'Half Day', campus_scope: 'NAI', blocks: [
    { period_number: 1, start_time: '07:28', end_time: '07:51' },
  ] } })
  const halfDay = (await as.rpc<BellSchedule[]>('admin_list_bell_schedules')).find((schedule) => schedule.id === SCHEDULE.halfDay) as BellSchedule
  expect(halfDay).toMatchObject({ display_name: 'Half Day', campus_scope: 'BOTH', schedule_key: 'half_day' })

  // A custom schedule cannot drop a campus it is assigned to, nor stop covering both campuses while it is the default.
  await as.rpc('admin_bulk_assign_school_days', { p_dates: ['2026-08-24'], p_campuses: ['NASH'], p_day_type: 'A', p_no_school: false, p_schedule_id: customId })
  expect(await as.rpcError('admin_save_bell_schedule', { p_schedule: schedulePayload({ id: customId, campus_scope: 'NAI' }) }))
    .toEqual({ code: '23514', message: 'bell_schedule_campus_mismatch' })
  await as.rpc('admin_save_bell_schedule', { p_schedule: schedulePayload({ id: customId, campus_scope: 'NASH' }) })
  await as.rpc('admin_save_bell_schedule', { p_schedule: schedulePayload({ id: customId, campus_scope: 'BOTH' }) })
  await as.rpc('admin_update_bell_schedule_settings', { p_settings: { ...VALID_SETTINGS, default_schedule_id: customId } })
  expect(await as.rpcError('admin_save_bell_schedule', { p_schedule: schedulePayload({ id: customId, campus_scope: 'NASH' }) }))
    .toEqual({ code: '23514', message: 'default_bell_schedule_must_cover_both_campuses' })

  // Archiving: unknown, built-in, assigned, default, then a free schedule.
  expect(await as.rpcError('admin_archive_bell_schedule', { p_schedule_id: '00000000-0000-4000-8000-00000000abcd' })).toEqual({ code: 'P0002', message: 'bell_schedule_not_found' })
  expect(await as.rpcError('admin_archive_bell_schedule', { p_schedule_id: null })).toEqual({ code: 'P0002', message: 'bell_schedule_not_found' })
  expect(await as.rpcError('admin_archive_bell_schedule', { p_schedule_id: SCHEDULE.regular })).toEqual({ code: '22023', message: 'builtin_bell_schedule_cannot_be_archived' })
  expect(await as.rpcError('admin_archive_bell_schedule', { p_schedule_id: customId })).toEqual({ code: '23503', message: 'bell_schedule_is_in_use' })
  await as.rpc('admin_clear_school_day_overrides', { p_dates: ['2026-08-24'], p_campuses: ['NASH'] })
  expect(await as.rpcError('admin_archive_bell_schedule', { p_schedule_id: customId })).toEqual({ code: '23503', message: 'bell_schedule_is_in_use' })
  expect(await as.rpc('admin_archive_bell_schedule', { p_schedule_id: secondId })).toBeNull()
  const archived = (await as.rpc<BellSchedule[]>('admin_list_bell_schedules')).find((schedule) => schedule.id === secondId) as BellSchedule
  expect(archived.archived_at).not.toBeNull()
  // An archived schedule can no longer be assigned or made the default.
  expect(await as.rpcError('admin_bulk_assign_school_days', { p_dates: ['2026-08-24'], p_campuses: ['NASH'], p_day_type: 'A', p_no_school: false, p_schedule_id: secondId }))
    .toEqual({ code: 'P0002', message: 'bell_schedule_not_found' })
  expect(await as.rpcError('admin_update_bell_schedule_settings', { p_settings: { ...VALID_SETTINGS, default_schedule_id: secondId } }))
    .toEqual({ code: '22023', message: 'invalid_default_bell_schedule' })

  await backend.inspect('definitions', {
    pg: `select schedule_key, display_name, campus_scope, warning_time::text as warning_time, is_builtin::int as is_builtin,
           (archived_at is not null)::int as archived, created_by from private.bell_schedule_definitions order by schedule_key`,
    sqlite: `select schedule_key, display_name, campus_scope, warning_time, is_builtin, archived_at is not null as archived, created_by
             from bell_schedule_definitions order by schedule_key`,
  }, [], {})
  await backend.inspect('admin events', ADMIN_EVENTS)
})

scenario('administrators read and update the school-year and sync settings', async (backend) => {
  const admin = await backend.user({ admin: true })
  const as = backend.as(admin)

  const before = await as.rpc<Record<string, unknown>>('admin_get_bell_schedule_settings')
  expect(before).toMatchObject({
    school_year_start: '2026-08-18', semester_2_start: '2027-01-12', school_year_end: '2027-05-28', default_schedule_id: SCHEDULE.regular,
    school_timezone: 'America/New_York', sync_enabled: false, sync_time: '06:00',
  })
  // Only the newsletter document is exposed, never the bell-schedule source document.
  expect(before).toHaveProperty('newsletter_document_url')
  expect(before).not.toHaveProperty('bell_schedule_document_url')

  const invalid: [Record<string, unknown> | null, string, string][] = [
    [{ ...VALID_SETTINGS, semester_2_start: '2026-08-01' }, '22023', 'invalid_school_year_dates'],
    [{ ...VALID_SETTINGS, semester_2_start: '2026-08-18' }, '22023', 'invalid_school_year_dates'],
    [{ ...VALID_SETTINGS, school_year_end: '2027-01-11' }, '22023', 'invalid_school_year_dates'],
    [{ ...VALID_SETTINGS, sync_time: '7:15' }, '22023', 'invalid_sync_time'],
    [{ ...VALID_SETTINGS, sync_time: null }, '22023', 'invalid_sync_time'],
    [{ ...VALID_SETTINGS, newsletter_document_url: 'https://example.com/document/d/abc' }, '22023', 'invalid_google_docs_url'],
    [{ ...VALID_SETTINGS, newsletter_document_url: 'http://docs.google.com/document/d/abc' }, '22023', 'invalid_google_docs_url'],
    [{ ...VALID_SETTINGS, default_schedule_id: SCHEDULE.naiEarlyDismissal }, '22023', 'invalid_default_bell_schedule'],
    [{ ...VALID_SETTINGS, default_schedule_id: null }, '22023', 'invalid_default_bell_schedule'],
    [{ ...VALID_SETTINGS, default_schedule_id: '00000000-0000-4000-8000-00000000abcd' }, '22023', 'invalid_default_bell_schedule'],
    [{ ...VALID_SETTINGS, default_schedule_id: 'nope' }, '22P02', 'invalid input syntax for type uuid: "nope"'],
    [{ ...VALID_SETTINGS, school_year_start: 'someday' }, '22007', '<date>'],
    [{ ...VALID_SETTINGS, school_year_end: '2027-02-30' }, '22008', '<date>'],
    [{ ...VALID_SETTINGS, sync_enabled: 'maybe' }, '22P02', 'invalid input syntax for type boolean: "maybe"'],
    // A missing date makes the order check NULL, so the failure comes from the NOT NULL column.
    [{ ...VALID_SETTINGS, school_year_start: null }, '23502', '<not null>'],
    // One comparison false is enough even when another date is missing.
    [{ ...VALID_SETTINGS, school_year_start: null, semester_2_start: '2027-06-01' }, '22023', 'invalid_school_year_dates'],
    [null, '22023', 'invalid_sync_time'],
  ]
  for (const [payload, code, message] of invalid) {
    const failure = await as.rpcError('admin_update_bell_schedule_settings', { p_settings: payload })
    expect(failure.code).toBe(code)
    if (!message.startsWith('<')) expect(failure.message).toBe(message)
  }

  expect(await as.rpc('admin_update_bell_schedule_settings', { p_settings: VALID_SETTINGS })).toBeNull()
  expect(await as.rpc('admin_get_bell_schedule_settings')).toMatchObject({
    sync_enabled: true, sync_time: '07:15', newsletter_document_url: VALID_SETTINGS.newsletter_document_url,
  })
  // `sync_enabled` defaults to false; text spellings of booleans are accepted; the end may equal the semester start.
  await as.rpc('admin_update_bell_schedule_settings', { p_settings: { ...VALID_SETTINGS, sync_enabled: undefined, semester_2_start: '2027-05-28' } })
  expect(await as.rpc('admin_get_bell_schedule_settings')).toMatchObject({ sync_enabled: false, semester_2_start: '2027-05-28' })
  await as.rpc('admin_update_bell_schedule_settings', { p_settings: { ...VALID_SETTINGS, sync_enabled: ' Yes ', sync_time: ' 23:59 ' } })
  expect(await as.rpc('admin_get_bell_schedule_settings')).toMatchObject({ sync_enabled: true, sync_time: '23:59' })
  // Postgres date input also takes compact dates, a trailing time of day, and `epoch`.
  await as.rpc('admin_update_bell_schedule_settings', { p_settings: {
    ...VALID_SETTINGS, school_year_start: ' EPOCH ', semester_2_start: '20270112', school_year_end: '2027-5-28T10:00', sync_enabled: 'of',
  } })
  expect(await as.rpc('admin_get_bell_schedule_settings')).toMatchObject({
    school_year_start: '1970-01-01', semester_2_start: '2027-01-12', school_year_end: '2027-05-28', sync_enabled: false,
  })

  await backend.inspect('settings row', {
    pg: `select school_year_start::text as a, semester_2_start::text as b, school_year_end::text as c, sync_enabled::int as enabled,
           sync_time::text as sync_time, updated_by, last_scheduled_claim_date from private.school_year_settings`,
    sqlite: `select school_year_start as a, semester_2_start as b, school_year_end as c, sync_enabled as enabled, sync_time, updated_by,
             last_scheduled_claim_date from school_year_settings`,
  })
  await backend.inspect('admin events', ADMIN_EVENTS)
})

scenario('administrators assign, unlock and clear school days for both campuses', async (backend) => {
  const admin = await backend.user({ admin: true })
  const as = backend.as(admin)
  const assign = (overrides: Record<string, unknown>) => ({
    p_dates: ['2026-08-24'], p_campuses: ['NAI', 'NASH'], p_day_type: 'A', p_no_school: false, p_schedule_id: SCHEDULE.regular, ...overrides,
  })

  const invalid: [Record<string, unknown>, string, string][] = [
    [assign({ p_dates: [] }), '22023', 'school_day_bulk_assignment_out_of_bounds'],
    [assign({ p_dates: null }), '22023', 'school_day_bulk_assignment_out_of_bounds'],
    [assign({ p_dates: Array.from({ length: 63 }, () => '2026-08-24') }), '22023', 'school_day_bulk_assignment_out_of_bounds'],
    [assign({ p_campuses: [] }), '22023', 'school_day_bulk_assignment_out_of_bounds'],
    [assign({ p_campuses: ['NAI', 'NASH', 'NAI'] }), '22023', 'school_day_bulk_assignment_out_of_bounds'],
    [assign({ p_day_type: 'C' }), '22023', 'invalid_school_day_type'],
    [assign({ p_day_type: 'a' }), '22023', 'invalid_school_day_type'],
    [assign({ p_no_school: true }), '22023', 'no_school_cannot_have_schedule'],
    [assign({ p_schedule_id: null }), '22023', 'schedule_required_for_school_day'],
    [assign({ p_schedule_id: '00000000-0000-4000-8000-00000000abcd' }), 'P0002', 'bell_schedule_not_found'],
    [assign({ p_dates: ['2026-08-24', '2026-08-10'] }), '22023', 'school_day_outside_configured_year'],
    [assign({ p_campuses: ['NAI', 'Elsewhere'] }), '22023', 'invalid_school_day_campus'],
    [assign({ p_schedule_id: SCHEDULE.nashEarlyDismissal }), '22023', 'bell_schedule_campus_mismatch'],
    [assign({ p_dates: ['2026-13-01'] }), '22008', '<date>'],
    [assign({ p_dates: ['soon'] }), '22007', '<date>'],
    // Neither no-school rule fires for a NULL flag; the NOT NULL column rejects it.
    [assign({ p_no_school: null, p_schedule_id: null }), '23502', '<not null>'],
  ]
  for (const [args, code, message] of invalid) {
    const failure = await as.rpcError('admin_bulk_assign_school_days', args)
    expect(failure.code).toBe(code)
    if (!message.startsWith('<')) expect(failure.message).toBe(message)
  }
  // Nothing was written by the failed calls (each call is one transaction).
  expect(await backend.inspect('days after failures', SCHOOL_DAYS)).toEqual([])

  // Campuses are upper-cased; a duplicated date is written (and counted) twice.
  expect(await as.rpc('admin_bulk_assign_school_days', assign({ p_dates: ['2026-08-24', '2026-08-25', '2026-08-24'], p_campuses: ['nai', 'NASH'] }))).toBe(6)
  expect(await as.rpc('admin_bulk_assign_school_days', assign({ p_dates: ['2026-08-26'], p_campuses: ['NAI'], p_day_type: null, p_no_school: true, p_schedule_id: null }))).toBe(1)
  expect(await as.rpc('admin_bulk_assign_school_days', assign({ p_dates: ['2026-08-27'], p_campuses: ['NASH'], p_day_type: 'B', p_schedule_id: SCHEDULE.nashEarlyDismissal }))).toBe(1)
  // Weekends may be assigned; they still read as no-school days.
  expect(await as.rpc('admin_bulk_assign_school_days', assign({ p_dates: ['2026-08-29'], p_campuses: ['NAI'] }))).toBe(1)

  const days = await as.rpc<AdminDay[]>('admin_list_school_days', { p_start_date: '2026-08-23', p_days: 8 })
  expect(days).toHaveLength(16)
  expect(days[0]).toMatchObject({ date: '2026-08-23', campus: 'NAI', no_school: true, schedule_id: null, source: 'default', manual_locked: false })
  expect(days[2]).toMatchObject({ date: '2026-08-24', campus: 'NAI', day_type: 'A', schedule_key: 'regular', source: 'manual', manual_locked: true, evidence: 'Assigned manually in ScheduleShare' })
  expect(days.find((day) => day.date === '2026-08-26' && day.campus === 'NAI')).toMatchObject({ no_school: true, schedule_key: null })
  expect(days.find((day) => day.date === '2026-08-26' && day.campus === 'NASH')).toMatchObject({ no_school: false, schedule_key: 'regular', source: 'default' })
  expect(days.find((day) => day.date === '2026-08-27' && day.campus === 'NASH')).toMatchObject({ schedule_key: 'nash_early_dismissal', day_type: 'B' })
  expect(days.find((day) => day.date === '2026-08-29' && day.campus === 'NAI')).toMatchObject({ no_school: true, schedule_id: null, day_type: 'A', manual_locked: true })
  // Outside the school year every day is closed.
  const summer = await as.rpc<AdminDay[]>('admin_list_school_days', { p_start_date: '2027-05-28', p_days: 62 })
  expect(summer).toHaveLength(124)
  expect(summer.slice(2).every((day) => day.no_school && day.schedule_id === null)).toBe(true)
  for (const count of [0, 63, null]) {
    expect(await as.rpcError('admin_list_school_days', { p_start_date: '2026-08-24', p_days: count })).toEqual({ code: '22023', message: 'school_day_window_out_of_bounds' })
  }
  expect(await as.rpcError('admin_list_school_days', { p_start_date: null, p_days: 1 })).toEqual({ code: '22023', message: 'school_day_window_out_of_bounds' })

  // Unlocking affects only locked rows; campus matching is exact.
  expect(await as.rpc('admin_unlock_school_day_overrides', { p_dates: ['2026-08-24'], p_campuses: ['nai'] })).toBe(0)
  expect(await as.rpc('admin_unlock_school_day_overrides', { p_dates: ['2026-08-24', '2026-08-25'], p_campuses: ['NAI'] })).toBe(2)
  expect(await as.rpc('admin_unlock_school_day_overrides', { p_dates: ['2026-08-24'], p_campuses: ['NAI'] })).toBe(0)
  expect((await as.rpc<AdminDay[]>('admin_list_school_days', { p_start_date: '2026-08-24', p_days: 1 }))[0])
    .toMatchObject({ source: 'manual', manual_locked: false })
  // Re-assigning locks the day again.
  expect(await as.rpc('admin_bulk_assign_school_days', assign({ p_dates: ['2026-08-25'], p_campuses: ['NAI'], p_day_type: 'B' }))).toBe(1)
  expect(await as.rpc('admin_clear_school_day_overrides', { p_dates: ['2026-08-24', '2026-08-26'], p_campuses: ['NAI', 'NASH'] })).toBe(3)
  expect(await as.rpc('admin_clear_school_day_overrides', { p_dates: ['2026-08-24'], p_campuses: ['NAI'] })).toBe(0)
  for (const name of ['admin_unlock_school_day_overrides', 'admin_clear_school_day_overrides']) {
    expect(await as.rpcError(name, { p_dates: [], p_campuses: ['NAI'] })).toEqual({ code: '22023', message: 'school_day_bulk_assignment_out_of_bounds' })
    expect(await as.rpcError(name, { p_dates: ['2026-08-24'], p_campuses: null })).toEqual({ code: '22023', message: 'school_day_bulk_assignment_out_of_bounds' })
    expect(await as.rpcError(name, { p_dates: ['2026-08-24'], p_campuses: ['NAI', 'NASH', 'NAI'] })).toEqual({ code: '22023', message: 'school_day_bulk_assignment_out_of_bounds' })
  }

  await backend.inspect('school days', SCHOOL_DAYS)
  await backend.inspect('admin events', ADMIN_EVENTS)
})

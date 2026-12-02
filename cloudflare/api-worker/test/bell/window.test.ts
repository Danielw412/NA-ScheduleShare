import { expect } from 'vitest'
import { scenario } from '../support/scenario'
import { SCHEDULE, type WindowDay } from './helpers'

// Port of the window assertions in supabase/tests/database/bell_schedule_countdown.test.sql, plus the
// calendar edges (outside the school year, weekends, semesters) and every error branch.

scenario('guests read a bounded window of the real bell schedule', async (backend) => {
  // 2026-08-14 (Friday) is before the seeded school year (2026-08-18 .. 2027-05-28).
  const window = await backend.anon.rpc<WindowDay[]>('get_guest_bell_schedule_window', { p_start_date: '2026-08-14', p_days: 21, p_campus: 'NASH' })
  expect(window).toHaveLength(21)
  expect(window.map((day) => day.date).slice(0, 4)).toEqual(['2026-08-14', '2026-08-15', '2026-08-16', '2026-08-17'])
  expect(window[0]).toMatchObject({ campus: 'NASH', no_school: true, schedule: null, source: 'default', semester: 'semester_1', day_type: null })
  const monday = window.find((day) => day.date === '2026-08-24') as WindowDay
  expect(monday).toMatchObject({ no_school: false, source: 'default' })
  expect(monday.schedule).toMatchObject({ schedule_key: 'regular', warning_time: '07:24', is_builtin: true, archived_at: null })
  expect(monday.schedule?.blocks[0]).toMatchObject({ position: 1, kind: 'class', label: 'Period 1', period_number: 1, start_time: '07:28', end_time: '08:08' })
  expect(monday.schedule?.blocks[1]).toMatchObject({ kind: 'non_class', label: 'Homeroom', period_number: null })
  const saturday = window.find((day) => day.date === '2026-08-22') as WindowDay
  expect(saturday).toMatchObject({ no_school: true, schedule: null })

  // The campus defaults to NASH and is trimmed and upper-cased.
  const defaulted = await backend.anon.rpc<WindowDay[]>('get_guest_bell_schedule_window', { p_start_date: '2026-08-24', p_days: 1 })
  expect(defaulted[0].campus).toBe('NASH')
  const nai = await backend.anon.rpc<WindowDay[]>('get_guest_bell_schedule_window', { p_start_date: '2026-08-24', p_days: 1, p_campus: ' nai ' })
  expect(nai[0].campus).toBe('NAI')

  // Semester boundary and the end of the year.
  const semesters = await backend.anon.rpc<WindowDay[]>('get_guest_bell_schedule_window', { p_start_date: '2027-01-11', p_days: 2, p_campus: 'NAI' })
  expect(semesters.map((day) => day.semester)).toEqual(['semester_1', 'semester_2'])
  const yearEnd = await backend.anon.rpc<WindowDay[]>('get_guest_bell_schedule_window', { p_start_date: '2027-05-27', p_days: 6, p_campus: 'NAI' })
  expect(yearEnd.map((day) => day.no_school)).toEqual([false, false, true, true, true, true])

  // A signed-in caller may use the guest window too.
  const student = await backend.user()
  expect(await backend.as(student).rpc<WindowDay[]>('get_guest_bell_schedule_window', { p_start_date: '2026-08-24', p_days: 1, p_campus: 'NAI' })).toHaveLength(1)

  for (const [args, message] of [
    [{ p_start_date: '2026-08-24', p_days: 22, p_campus: 'NASH' }, 'bell_schedule_window_out_of_bounds'],
    [{ p_start_date: '2026-08-24', p_days: 0, p_campus: 'NASH' }, 'bell_schedule_window_out_of_bounds'],
    [{ p_start_date: null, p_days: 1, p_campus: 'NASH' }, 'bell_schedule_window_out_of_bounds'],
    [{ p_start_date: '2026-08-24', p_days: null, p_campus: 'NASH' }, 'bell_schedule_window_out_of_bounds'],
    // The bounds are checked before the campus.
    [{ p_start_date: '2026-08-24', p_days: 22, p_campus: 'OTHER' }, 'bell_schedule_window_out_of_bounds'],
    [{ p_start_date: '2026-08-24', p_days: 1, p_campus: 'OTHER' }, 'invalid_bell_schedule_campus'],
    [{ p_start_date: '2026-08-24', p_days: 1, p_campus: null }, 'invalid_bell_schedule_campus'],
  ] as const) {
    expect(await backend.anon.rpcError('get_guest_bell_schedule_window', args)).toEqual({ code: '22023', message })
  }
  // Not granted to the server role.
  expect((await backend.service.rpcError('get_guest_bell_schedule_window', { p_start_date: '2026-08-24', p_days: 1 })).code).toBe('42501')
})

scenario('a student window resolves the campus from the grade and applies campus overrides', async (backend) => {
  const freshman = await backend.user({ grade: 9 })
  const junior = await backend.user({ grade: 11 })
  const ungraded = await backend.user({ grade: null, onboarded: false })
  const suspended = await backend.user({ grade: 10, suspended: 'Spam' })
  const admin = await backend.user({ admin: true })

  const window = await backend.as(freshman).rpc<WindowDay[]>('get_my_bell_schedule_window', { p_start_date: '2026-08-24', p_days: 21 })
  expect(window).toHaveLength(21)
  expect(window[0]).toMatchObject({ campus: 'NAI', no_school: false, source: 'default' })
  expect(window[0].schedule?.schedule_key).toBe('regular')
  expect((await backend.as(junior).rpc<WindowDay[]>('get_my_bell_schedule_window', { p_start_date: '2026-08-24', p_days: 1 }))[0].campus).toBe('NASH')
  // `grade not in (9, 10, 11, 12)` is NULL for a missing grade, so the original falls back to NASH instead of raising.
  expect((await backend.as(ungraded).rpc<WindowDay[]>('get_my_bell_schedule_window', { p_start_date: '2026-08-24', p_days: 1 }))[0].campus).toBe('NASH')

  // NAI gets a half day on 2026-08-24, both campuses have no school on 2026-08-25, and a Saturday is assigned too.
  await backend.as(admin).rpc('admin_bulk_assign_school_days', {
    p_dates: ['2026-08-24'], p_campuses: ['NAI'], p_day_type: 'A', p_no_school: false, p_schedule_id: SCHEDULE.halfDay,
  })
  await backend.as(admin).rpc('admin_bulk_assign_school_days', {
    p_dates: ['2026-08-25'], p_campuses: ['NAI', 'NASH'], p_day_type: null, p_no_school: true, p_schedule_id: null,
  })
  await backend.as(admin).rpc('admin_bulk_assign_school_days', {
    p_dates: ['2026-08-29'], p_campuses: ['NAI'], p_day_type: 'B', p_no_school: false, p_schedule_id: SCHEDULE.regular,
  })
  const naiDays = await backend.as(freshman).rpc<WindowDay[]>('get_my_bell_schedule_window', { p_start_date: '2026-08-24', p_days: 6 })
  expect(naiDays[0]).toMatchObject({ day_type: 'A', source: 'manual', no_school: false })
  expect(naiDays[0].schedule?.schedule_key).toBe('half_day')
  expect(naiDays[1]).toMatchObject({ no_school: true, schedule: null, source: 'manual' })
  // A weekend stays a no-school day, but still reports the assignment's day type and source.
  expect(naiDays[5]).toMatchObject({ date: '2026-08-29', no_school: true, schedule: null, day_type: 'B', source: 'manual' })
  const nashDays = await backend.as(junior).rpc<WindowDay[]>('get_my_bell_schedule_window', { p_start_date: '2026-08-24', p_days: 2 })
  expect(nashDays[0]).toMatchObject({ day_type: null, source: 'default' })
  expect(nashDays[0].schedule?.schedule_key).toBe('regular')
  expect(nashDays[1]).toMatchObject({ no_school: true })

  expect(await backend.as(freshman).rpcError('get_my_bell_schedule_window', { p_start_date: '2026-08-24', p_days: 22 }))
    .toEqual({ code: '22023', message: 'bell_schedule_window_out_of_bounds' })
  expect(await backend.as(suspended).rpcError('get_my_bell_schedule_window', { p_start_date: '2026-08-24', p_days: 1 }))
    .toEqual({ code: '42501', message: 'active_account_required' })
  expect((await backend.anon.rpcError('get_my_bell_schedule_window', { p_start_date: '2026-08-24', p_days: 1 })).code).toBe('42501')
})

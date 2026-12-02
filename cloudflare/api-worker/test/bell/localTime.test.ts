import { describe, expect, test } from 'vitest'
import { createClock, createCtx, type Ctx } from '../../src/core/context'
import { applyMigrations } from '../../src/db/migrate'
import { migrations } from '../../src/db/migrations'
import { addDays, addToTimeOfDay, dateSeries, isWeekend, localDate, timeToMs, toLocalDateTime } from '../../src/domain/bell/localTime'
import { bellScheduleSyncDueAt, isBellScheduleSyncDue, serviceClaimBellScheduleSync } from '../../src/domain/bell/sync'
import { openNodeDb } from '../support/nodeDb'

describe('school-local date and time (America/New_York)', () => {
  test('spring-forward Sunday (2026-03-08): 01:59:59 EST is followed by 03:00:00 EDT', () => {
    expect(toLocalDateTime('2026-03-08T06:59:59.000Z')).toMatchObject({ date: '2026-03-08', time: '01:59:59' })
    expect(toLocalDateTime('2026-03-08T07:00:00.000Z')).toMatchObject({ date: '2026-03-08', time: '03:00:00' })
    // Offsets: -05:00 before, -04:00 after.
    expect(toLocalDateTime('2026-03-08T04:59:59.999Z')).toMatchObject({ date: '2026-03-07', time: '23:59:59' })
    expect(toLocalDateTime('2026-03-09T04:00:00.000Z')).toMatchObject({ date: '2026-03-09', time: '00:00:00' })
  })

  test('fall-back Sunday (2026-11-01): 01:00-01:59 happens twice', () => {
    expect(toLocalDateTime('2026-11-01T05:30:00.000Z')).toMatchObject({ date: '2026-11-01', time: '01:30:00' })
    expect(toLocalDateTime('2026-11-01T06:30:00.000Z')).toMatchObject({ date: '2026-11-01', time: '01:30:00' })
    expect(toLocalDateTime('2026-11-01T03:59:59.000Z')).toMatchObject({ date: '2026-10-31', time: '23:59:59' })
    expect(toLocalDateTime('2026-11-02T05:00:00.000Z')).toMatchObject({ date: '2026-11-02', time: '00:00:00' })
  })

  test('midnight boundaries use the local date, not the UTC date', () => {
    expect(localDate('2026-11-26T04:59:59.999Z')).toBe('2026-11-25')
    expect(localDate('2026-11-26T05:00:00.000Z')).toBe('2026-11-26')
    expect(toLocalDateTime('2026-11-26T05:00:00.000Z')).toEqual({ date: '2026-11-26', time: '00:00:00', msOfDay: 0 })
    expect(toLocalDateTime('2026-07-01T03:59:59.250Z')).toEqual({ date: '2026-06-30', time: '23:59:59', msOfDay: 86_399_250 })
    expect(localDate('2026-12-31T23:30:00.000Z')).toBe('2026-12-31')
    expect(localDate('2027-01-01T05:00:00.000Z')).toBe('2027-01-01')
  })

  test('weekends follow the calendar date', () => {
    expect(isWeekend('2026-08-22')).toBe(true) // Saturday
    expect(isWeekend('2026-08-23')).toBe(true) // Sunday
    expect(isWeekend('2026-08-24')).toBe(false) // Monday
    expect(isWeekend('2026-08-28')).toBe(false) // Friday
    expect(isWeekend('2026-03-08')).toBe(true) // DST Sunday
    expect(isWeekend('2026-11-01')).toBe(true) // DST Sunday
  })

  test('date arithmetic crosses months, years, leap days and DST without drifting', () => {
    expect(addDays('2026-03-07', 1)).toBe('2026-03-08')
    expect(addDays('2026-03-08', 1)).toBe('2026-03-09')
    expect(addDays('2026-11-01', 1)).toBe('2026-11-02')
    expect(addDays('2026-12-31', 1)).toBe('2027-01-01')
    expect(addDays('2028-02-28', 1)).toBe('2028-02-29')
    expect(addDays('2026-01-01', -14)).toBe('2025-12-18')
    expect(dateSeries('2026-10-30', 4)).toEqual(['2026-10-30', '2026-10-31', '2026-11-01', '2026-11-02'])
  })

  test('time-of-day arithmetic wraps at midnight like Postgres time + interval', () => {
    expect(addToTimeOfDay(timeToMs('06:00:00'), 300)).toBe(timeToMs('06:05:00'))
    expect(addToTimeOfDay(timeToMs('23:58:00'), 300)).toBe(timeToMs('00:03:00'))
  })
})

describe('scheduled sync due rule', () => {
  const settings = { sync_enabled: 1, sync_time: '06:00:00', last_scheduled_claim_date: null }

  test('due only within five minutes after sync_time, local time', () => {
    // 06:00 EST is 11:00 UTC in winter, 10:00 UTC in summer.
    expect(bellScheduleSyncDueAt(settings, '2026-12-01T10:59:59.999Z')).toBe(false)
    expect(bellScheduleSyncDueAt(settings, '2026-12-01T11:00:00.000Z')).toBe(true)
    expect(bellScheduleSyncDueAt(settings, '2026-12-01T11:04:59.999Z')).toBe(true)
    expect(bellScheduleSyncDueAt(settings, '2026-12-01T11:05:00.000Z')).toBe(false)
    expect(bellScheduleSyncDueAt(settings, '2026-06-01T10:02:00.000Z')).toBe(true)
    expect(bellScheduleSyncDueAt(settings, '2026-06-01T11:02:00.000Z')).toBe(false)
  })

  test('both DST transition mornings', () => {
    expect(bellScheduleSyncDueAt(settings, '2026-03-08T10:01:00.000Z')).toBe(true) // 06:01 EDT
    expect(bellScheduleSyncDueAt(settings, '2026-03-08T11:01:00.000Z')).toBe(false) // 07:01 EDT
    expect(bellScheduleSyncDueAt(settings, '2026-11-01T11:01:00.000Z')).toBe(true) // 06:01 EST
    expect(bellScheduleSyncDueAt(settings, '2026-11-01T10:01:00.000Z')).toBe(false) // 05:01 EST
  })

  test('disabled, already claimed today, or a window that wraps past midnight is never due', () => {
    expect(bellScheduleSyncDueAt({ ...settings, sync_enabled: 0 }, '2026-12-01T11:01:00.000Z')).toBe(false)
    expect(bellScheduleSyncDueAt({ ...settings, last_scheduled_claim_date: '2026-12-01' }, '2026-12-01T11:01:00.000Z')).toBe(false)
    expect(bellScheduleSyncDueAt({ ...settings, last_scheduled_claim_date: '2026-11-30' }, '2026-12-01T11:01:00.000Z')).toBe(true)
    // 23:58 + 5 minutes is 00:03, so `local >= end` holds at 23:59: the original never fired after 23:55.
    expect(bellScheduleSyncDueAt({ ...settings, sync_time: '23:58:00' }, '2026-12-02T04:59:00.000Z')).toBe(false)
    expect(bellScheduleSyncDueAt({ ...settings, sync_time: '23:54:00' }, '2026-12-02T04:58:00.000Z')).toBe(true)
  })
})

function portCtxAt(iso: string): Ctx {
  const db = openNodeDb()
  applyMigrations(db, migrations)
  const fixed = Date.parse(iso)
  return createCtx({ db, caller: { role: 'service', userId: null }, clock: createClock(() => fixed), now: iso })
}

describe('isBellScheduleSyncDue and the scheduled claim at fixed instants', () => {
  test('a scheduled claim on the fall-back morning records the local date', () => {
    const ctx = portCtxAt('2026-11-01T11:02:00.000Z') // 06:02 EST
    ctx.db.run(`UPDATE school_year_settings SET sync_enabled = 1, sync_time = '06:00:00' WHERE singleton = 1`)
    expect(isBellScheduleSyncDue(ctx)).toBe(true)
    const claim = serviceClaimBellScheduleSync(ctx, null, 'scheduled', false)
    expect(claim).toMatchObject({ claimed: true, preview: false, school_timezone: 'America/New_York' })
    expect(ctx.db.value('SELECT last_scheduled_claim_date FROM school_year_settings')).toBe('2026-11-01')
    expect(ctx.db.value(`SELECT claimed_school_date FROM bell_schedule_sync_runs WHERE trigger_type = 'scheduled'`)).toBe('2026-11-01')
    expect(isBellScheduleSyncDue(ctx)).toBe(false)
    expect(serviceClaimBellScheduleSync(ctx, null, 'scheduled', false)).toEqual({ claimed: false, reason: 'already_claimed' })
  })

  test('just after local midnight the claim belongs to the new local day, not the UTC day', () => {
    const ctx = portCtxAt('2026-11-27T05:01:00.000Z') // 00:01 EST on 2026-11-27
    ctx.db.run(`UPDATE school_year_settings SET sync_enabled = 1, sync_time = '00:00:00', last_scheduled_claim_date = '2026-11-26' WHERE singleton = 1`)
    expect(isBellScheduleSyncDue(ctx)).toBe(true)
    expect(serviceClaimBellScheduleSync(ctx, null, 'scheduled', false)).toMatchObject({ claimed: true })
    expect(ctx.db.value('SELECT last_scheduled_claim_date FROM school_year_settings')).toBe('2026-11-27')
  })

  test('not due outside the window', () => {
    const ctx = portCtxAt('2026-11-27T12:00:00.000Z') // 07:00 EST
    ctx.db.run(`UPDATE school_year_settings SET sync_enabled = 1, sync_time = '06:00:00' WHERE singleton = 1`)
    expect(isBellScheduleSyncDue(ctx)).toBe(false)
    expect(serviceClaimBellScheduleSync(ctx, null, 'scheduled', false)).toEqual({ claimed: false, reason: 'not_due' })
    expect(ctx.db.value('SELECT count(*) FROM bell_schedule_sync_runs')).toBe(0)
  })
})

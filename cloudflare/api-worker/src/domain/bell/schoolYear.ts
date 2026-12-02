import type { Ctx } from '../../core/context'
import { hoursMinutes } from './localTime'

/**
 * Reads of the bell-schedule tables shared by the bell functions:
 * `school_year_settings` (one row) and `bell_schedule_definitions` with
 * their blocks, shaped as `private.bell_schedule_json`.
 */

export interface SchoolYearSettingsRow {
  singleton: number
  school_year_start: string
  semester_2_start: string
  school_year_end: string
  default_schedule_id: string
  school_timezone: string
  sync_enabled: number
  /** `HH:MM:SS`. */
  sync_time: string
  bell_schedule_document_url: string
  newsletter_document_url: string
  last_scheduled_claim_date: string | null
  updated_by: string | null
  updated_at: string
}

/** `select * from private.school_year_settings where singleton`. The migrations seed the row; it is never deleted. */
export function getSchoolYearSettings(ctx: Ctx): SchoolYearSettingsRow {
  const settings = ctx.db.get<SchoolYearSettingsRow>('SELECT * FROM school_year_settings WHERE singleton = 1')
  if (!settings) throw new Error('school_year_settings has no row; the seed migration did not run.')
  return settings
}

export interface BellScheduleDefinitionRow {
  id: string
  schedule_key: string
  display_name: string
  campus_scope: 'BOTH' | 'NAI' | 'NASH'
  warning_time: string | null
  is_builtin: number
  archived_at: string | null
  created_by: string | null
  created_at: string
  updated_at: string
}

export function getBellScheduleDefinition(ctx: Ctx, id: string | null): BellScheduleDefinitionRow | undefined {
  if (id === null) return undefined
  return ctx.db.get<BellScheduleDefinitionRow>('SELECT * FROM bell_schedule_definitions WHERE id = ?', id)
}

export interface BellScheduleBlockJson {
  id: string
  position: number
  kind: string
  label: string
  period_number: number | null
  start_time: string
  end_time: string
}

export interface BellScheduleJson {
  id: string
  schedule_key: string
  display_name: string
  campus_scope: string
  warning_time: string | null
  is_builtin: boolean
  archived_at: string | null
  updated_at: string
  blocks: BellScheduleBlockJson[]
}

/** `private.bell_schedule_json(schedule_id)`: one definition with its blocks in position order, or null. */
export function bellScheduleJson(ctx: Ctx, scheduleId: string | null): BellScheduleJson | null {
  const schedule = getBellScheduleDefinition(ctx, scheduleId)
  if (!schedule) return null
  const blocks = ctx.db.all<{ id: string; position: number; block_kind: string; label: string; period_number: number | null; start_time: string; end_time: string }>(
    'SELECT id, "position" AS position, block_kind, label, period_number, start_time, end_time FROM bell_schedule_blocks WHERE schedule_id = ? ORDER BY "position"',
    schedule.id,
  )
  return {
    id: schedule.id,
    schedule_key: schedule.schedule_key,
    display_name: schedule.display_name,
    campus_scope: schedule.campus_scope,
    warning_time: schedule.warning_time === null ? null : hoursMinutes(schedule.warning_time),
    is_builtin: schedule.is_builtin === 1,
    archived_at: schedule.archived_at,
    updated_at: schedule.updated_at,
    blocks: blocks.map((block) => ({
      id: block.id,
      position: block.position,
      kind: block.block_kind,
      label: block.label,
      period_number: block.period_number,
      start_time: hoursMinutes(block.start_time),
      end_time: hoursMinutes(block.end_time),
    })),
  }
}

/** Memoizes `bellScheduleJson` within one call, where a window repeats the same few schedules. */
export function bellScheduleJsonCache(ctx: Ctx): (scheduleId: string | null) => BellScheduleJson | null {
  const cache = new Map<string | null, BellScheduleJson | null>()
  return (scheduleId) => {
    if (!cache.has(scheduleId)) cache.set(scheduleId, bellScheduleJson(ctx, scheduleId))
    return cache.get(scheduleId) ?? null
  }
}

import type { Ctx } from '../../core/context'
import { raise, SqlState } from '../../core/errors'
import { writeEventLog } from '../../core/eventLog'
import { requireAdmin } from '../../core/guards'
import { charLength, pgLower, pgUpper, trimSpaces } from '../../core/normalize'
import { bool, fromJson } from '../../core/values'
import { deleteBellScheduleBlocks, insertBellScheduleBlock } from '../../tables/bellScheduleBlocks'
import { dateSeries, hoursMinutes, isWeekend } from './localTime'
import {
  castInteger, castNullableBoolean, castNullableDate, castNullableUuid, castUuid, isHoursMinutes, jsonbTypeof, jsonField, jsonValue,
} from './pgText'
import {
  bellScheduleJson, getBellScheduleDefinition, getSchoolYearSettings, type BellScheduleDefinitionRow, type BellScheduleJson,
} from './schoolYear'
import { assignmentsByDate } from './window'

/**
 * Administrator tools for the bell schedule: schedule definitions, the
 * school-year settings that drive the newsletter sync, per-day campus
 * assignments, and the sync run history.
 */

function notNullViolation(table: string, column: string): never {
  raise(SqlState.notNull, `null value in column "${column}" of relation "${table}" violates not-null constraint`)
}

// ------------------------------------------------------------ definitions

/** `private.admin_list_bell_schedules()`: built-in schedules first, then by name. */
export function adminListBellSchedules(ctx: Ctx): BellScheduleJson[] {
  requireAdmin(ctx)
  const ids = ctx.db.all<{ id: string }>('SELECT id FROM bell_schedule_definitions ORDER BY is_builtin DESC, display_name')
  return ids.map((row) => bellScheduleJson(ctx, row.id) as BellScheduleJson)
}

/**
 * `private.admin_save_bell_schedule(payload)`: creates a schedule (no `id`)
 * or replaces an existing one's name, campus, warning time and all of its
 * blocks. Returns the schedule id.
 */
export function adminSaveBellSchedule(ctx: Ctx, payload: unknown): string {
  const actorId = requireAdmin(ctx)
  const inputKey = pgLower(trimSpaces(jsonField(payload, 'schedule_key') ?? ''))
  const inputName = trimSpaces(jsonField(payload, 'display_name') ?? '')
  const inputCampus = pgUpper(trimSpaces(jsonField(payload, 'campus_scope') ?? 'BOTH'))
  const warningText = trimSpaces(jsonField(payload, 'warning_time') ?? '') || null
  const blocks = jsonValue(payload, 'blocks')

  const idText = jsonField(payload, 'id')
  let existing: BellScheduleDefinitionRow | undefined
  if (idText !== null && idText !== '') {
    existing = getBellScheduleDefinition(ctx, castUuid(idText))
    if (!existing) raise(SqlState.notFound, 'bell_schedule_not_found')
  }

  if (inputName === '' || charLength(inputName) > 100) raise(SqlState.invalidParameter, 'invalid_bell_schedule_name')
  if (!['BOTH', 'NAI', 'NASH'].includes(inputCampus)) raise(SqlState.invalidParameter, 'invalid_bell_schedule_campus')
  if (warningText !== null && !isHoursMinutes(warningText)) raise(SqlState.invalidParameter, 'invalid_warning_time')
  // `jsonb_typeof(blocks) <> 'array' or ...` is NULL when `blocks` is missing, so a payload without blocks passes and saves none.
  const blocksType = jsonbTypeof(blocks)
  if (blocksType !== null && (blocksType !== 'array' || (blocks as unknown[]).length < 1 || (blocks as unknown[]).length > 30)) {
    raise(SqlState.invalidParameter, 'invalid_bell_schedule_blocks')
  }
  // bell_schedule_definitions_display_name_check: the function only rejects empty names.
  const assertNameConstraint = () => {
    if (charLength(inputName) < 2) {
      raise(SqlState.check, 'new row for relation "bell_schedule_definitions" violates check constraint "bell_schedule_definitions_display_name_check"')
    }
  }
  const warningTime = warningText === null ? null : `${warningText}:00`
  const now = ctx.clock()

  let savedScheduleId: string
  if (!existing) {
    if (!/^[a-z0-9][a-z0-9_]{1,62}$/.test(inputKey)) raise(SqlState.invalidParameter, 'invalid_bell_schedule_key')
    assertNameConstraint()
    savedScheduleId = ctx.newId()
    ctx.db.run(
      `INSERT INTO bell_schedule_definitions (id, schedule_key, display_name, campus_scope, warning_time, created_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      savedScheduleId, inputKey, inputName, inputCampus, warningTime, actorId, now, now,
    )
  } else {
    savedScheduleId = existing.id
    const builtin = existing.is_builtin === 1
    if (!builtin && inputCampus !== existing.campus_scope && ctx.db.get(
      `SELECT 1 FROM school_day_assignments WHERE schedule_id = ? AND campus <> ? AND ? <> 'BOTH'`,
      savedScheduleId, inputCampus, inputCampus,
    )) {
      raise(SqlState.check, 'bell_schedule_campus_mismatch')
    }
    if (!builtin && inputCampus !== 'BOTH' && ctx.db.get('SELECT 1 FROM school_year_settings WHERE default_schedule_id = ?', savedScheduleId)) {
      raise(SqlState.check, 'default_bell_schedule_must_cover_both_campuses')
    }
    assertNameConstraint()
    ctx.db.run(
      'UPDATE bell_schedule_definitions SET display_name = ?, campus_scope = ?, warning_time = ?, updated_at = ? WHERE id = ?',
      inputName, builtin ? existing.campus_scope : inputCampus, warningTime, now, savedScheduleId,
    )
    deleteBellScheduleBlocks(ctx, savedScheduleId)
  }

  let blockPosition = 0
  for (const block of Array.isArray(blocks) ? blocks : []) {
    blockPosition += 1
    const periodText = jsonField(block, 'period_number')
    const periodValue = periodText === null || periodText === '' ? null : castInteger(periodText)
    const startText = trimSpaces(jsonField(block, 'start_time') ?? '')
    const endText = trimSpaces(jsonField(block, 'end_time') ?? '')
    if (!isHoursMinutes(startText) || !isHoursMinutes(endText)) raise(SqlState.invalidParameter, 'invalid_bell_schedule_time')
    insertBellScheduleBlock(ctx, {
      scheduleId: savedScheduleId,
      position: blockPosition,
      blockKind: periodValue === null ? 'non_class' : 'class',
      label: trimSpaces(jsonField(block, 'label') ?? (periodValue === null ? '' : `Period ${periodValue}`)),
      periodNumber: periodValue,
      startTime: `${startText}:00`,
      endTime: `${endText}:00`,
    })
  }

  writeEventLog(ctx, {
    category: 'admin',
    name: existing ? 'bell_schedule_updated' : 'bell_schedule_created',
    actorId,
    subjectId: null,
    targetType: 'bell_schedule',
    targetId: savedScheduleId,
    result: 'succeeded',
    metadata: { schedule_key: existing?.schedule_key ?? inputKey, block_count: blockPosition },
  })
  return savedScheduleId
}

/** `private.admin_archive_bell_schedule(archived_schedule_id)`: hides a custom schedule that nothing uses. */
export function adminArchiveBellSchedule(ctx: Ctx, archivedScheduleId: string | null): void {
  const actorId = requireAdmin(ctx)
  const schedule = getBellScheduleDefinition(ctx, archivedScheduleId)
  if (!schedule) raise(SqlState.notFound, 'bell_schedule_not_found')
  if (schedule.is_builtin === 1) raise(SqlState.invalidParameter, 'builtin_bell_schedule_cannot_be_archived')
  if (ctx.db.get('SELECT 1 FROM school_day_assignments WHERE schedule_id = ?', schedule.id)
    || ctx.db.get('SELECT 1 FROM school_year_settings WHERE default_schedule_id = ?', schedule.id)) {
    raise(SqlState.foreignKey, 'bell_schedule_is_in_use')
  }
  const now = ctx.clock()
  ctx.db.run('UPDATE bell_schedule_definitions SET archived_at = ?, updated_at = ? WHERE id = ?', now, now, schedule.id)
  writeEventLog(ctx, {
    category: 'admin', name: 'bell_schedule_archived', actorId, subjectId: null, targetType: 'bell_schedule',
    targetId: schedule.id, result: 'succeeded', metadata: {},
  })
}

// ------------------------------------------------------------ settings

export interface BellScheduleSettingsJson {
  school_year_start: string
  semester_2_start: string
  school_year_end: string
  default_schedule_id: string
  school_timezone: string
  sync_enabled: boolean
  sync_time: string
  newsletter_document_url: string
  updated_at: string
}

/** `private.admin_get_bell_schedule_settings()`. The bell-schedule source document is deliberately not exposed. */
export function adminGetBellScheduleSettings(ctx: Ctx): BellScheduleSettingsJson {
  requireAdmin(ctx)
  const settings = getSchoolYearSettings(ctx)
  return {
    school_year_start: settings.school_year_start,
    semester_2_start: settings.semester_2_start,
    school_year_end: settings.school_year_end,
    default_schedule_id: settings.default_schedule_id,
    school_timezone: settings.school_timezone,
    sync_enabled: bool(settings.sync_enabled) === true,
    sync_time: hoursMinutes(settings.sync_time),
    newsletter_document_url: settings.newsletter_document_url,
    updated_at: settings.updated_at,
  }
}

/** SQL three-valued `a and b`. */
function and3(left: boolean | null, right: boolean | null): boolean | null {
  if (left === false || right === false) return false
  if (left === null || right === null) return null
  return true
}

/** `private.admin_update_bell_schedule_settings(payload)`. */
export function adminUpdateBellScheduleSettings(ctx: Ctx, payload: unknown): void {
  const actorId = requireAdmin(ctx)
  const firstDay = castNullableDate(jsonField(payload, 'school_year_start'), ctx.now)
  const semesterDay = castNullableDate(jsonField(payload, 'semester_2_start'), ctx.now)
  const lastDay = castNullableDate(jsonField(payload, 'school_year_end'), ctx.now)
  const defaultId = castNullableUuid(jsonField(payload, 'default_schedule_id'))
  const dailyTime = trimSpaces(jsonField(payload, 'sync_time') ?? '')
  const newsletterUrl = trimSpaces(jsonField(payload, 'newsletter_document_url') ?? '')

  // `not (first < semester and semester <= last)` raises only when the comparison is false, not when a date is missing.
  const dateOrder = and3(
    firstDay === null || semesterDay === null ? null : firstDay < semesterDay,
    semesterDay === null || lastDay === null ? null : semesterDay <= lastDay,
  )
  if (dateOrder === false) raise(SqlState.invalidParameter, 'invalid_school_year_dates')
  if (!isHoursMinutes(dailyTime)) raise(SqlState.invalidParameter, 'invalid_sync_time')
  if (!/^https:\/\/docs[.]google[.]com\/document\/d\/[A-Za-z0-9_-]+/.test(newsletterUrl)) raise(SqlState.invalidParameter, 'invalid_google_docs_url')
  if (defaultId === null || !ctx.db.get(
    `SELECT 1 FROM bell_schedule_definitions WHERE id = ? AND archived_at IS NULL AND campus_scope = 'BOTH'`, defaultId,
  )) {
    raise(SqlState.invalidParameter, 'invalid_default_bell_schedule')
  }
  const syncEnabled = castNullableBoolean(jsonField(payload, 'sync_enabled')) ?? false
  if (firstDay === null) notNullViolation('school_year_settings', 'school_year_start')
  if (semesterDay === null) notNullViolation('school_year_settings', 'semester_2_start')
  if (lastDay === null) notNullViolation('school_year_settings', 'school_year_end')

  ctx.db.run(
    `UPDATE school_year_settings
     SET school_year_start = ?, semester_2_start = ?, school_year_end = ?, default_schedule_id = ?, sync_enabled = ?,
         sync_time = ?, newsletter_document_url = ?, updated_by = ?, updated_at = ?
     WHERE singleton = 1`,
    firstDay, semesterDay, lastDay, defaultId, syncEnabled, `${dailyTime}:00`, newsletterUrl, actorId, ctx.clock(),
  )
  writeEventLog(ctx, {
    category: 'admin', name: 'bell_schedule_settings_updated', actorId, subjectId: null, targetType: 'bell_schedule_settings',
    targetId: null, result: 'succeeded', metadata: { sync_enabled: jsonField(payload, 'sync_enabled'), sync_time: dailyTime },
  })
}

// ------------------------------------------------------------ school days

export interface AdminSchoolDayJson {
  date: string
  campus: string
  day_type: string | null
  no_school: boolean
  schedule_id: string | null
  schedule_key: string | null
  source: string
  manual_locked: boolean
  evidence: string | null
}

const CAMPUSES = ['NAI', 'NASH'] as const

/** `private.admin_list_school_days(start_date, requested_days)`: both campuses for each day, including the automation lock. */
export function adminListSchoolDays(ctx: Ctx, startDate: string | null, requestedDays: number | null): AdminSchoolDayJson[] {
  requireAdmin(ctx)
  if (startDate === null || requestedDays === null || requestedDays < 1 || requestedDays > 62) {
    raise(SqlState.invalidParameter, 'school_day_window_out_of_bounds')
  }
  const settings = getSchoolYearSettings(ctx)
  const defaultKey = getBellScheduleDefinition(ctx, settings.default_schedule_id)?.schedule_key
  // The original inner-joined the default schedule, which always exists (foreign key).
  if (defaultKey === undefined) return []
  const days = dateSeries(startDate, requestedDays)
  const byCampus = new Map(CAMPUSES.map((campus) => [campus, assignmentsByDate(ctx, campus, days[0], days[days.length - 1])]))
  const keys = new Map<string, string | undefined>()
  const scheduleKey = (id: string): string | undefined => {
    if (!keys.has(id)) keys.set(id, getBellScheduleDefinition(ctx, id)?.schedule_key)
    return keys.get(id)
  }

  const result: AdminSchoolDayJson[] = []
  for (const date of days) {
    const closed = date < settings.school_year_start || date > settings.school_year_end || isWeekend(date)
    for (const campus of CAMPUSES) {
      const assignment = byCampus.get(campus)?.get(date)
      const assignedNoSchool = assignment ? bool(assignment.no_school) === true : false
      const showSchedule = !closed && !assignedNoSchool
      result.push({
        date,
        campus,
        day_type: assignment?.day_type ?? null,
        no_school: closed || assignedNoSchool,
        schedule_id: showSchedule ? assignment?.schedule_id ?? settings.default_schedule_id : null,
        schedule_key: showSchedule ? (assignment?.schedule_id ? scheduleKey(assignment.schedule_id) : undefined) ?? defaultKey : null,
        source: assignment?.source ?? 'default',
        manual_locked: assignment ? bool(assignment.manual_locked) === true : false,
        evidence: assignment?.evidence ?? null,
      })
    }
  }
  return result
}

function assertBulkBounds(schoolDates: readonly unknown[] | null, campuses: readonly unknown[] | null): void {
  if (schoolDates === null || schoolDates.length < 1 || schoolDates.length > 62
    || campuses === null || campuses.length < 1 || campuses.length > 2) {
    raise(SqlState.invalidParameter, 'school_day_bulk_assignment_out_of_bounds')
  }
}

/**
 * `private.admin_bulk_assign_school_days(...)`: sets the day type and
 * schedule (or no school) of the given dates on the given campuses and locks
 * them against the newsletter sync. Returns the number of rows written.
 */
export function adminBulkAssignSchoolDays(
  ctx: Ctx,
  schoolDates: (string | null)[] | null,
  campuses: (string | null)[] | null,
  nextDayType: string | null,
  nextNoSchool: boolean | null,
  nextScheduleId: string | null,
): number {
  const actorId = requireAdmin(ctx)
  assertBulkBounds(schoolDates, campuses)
  if (nextDayType !== null && nextDayType !== 'A' && nextDayType !== 'B') raise(SqlState.invalidParameter, 'invalid_school_day_type')
  if (nextNoSchool === true && nextScheduleId !== null) raise(SqlState.invalidParameter, 'no_school_cannot_have_schedule')
  if (nextNoSchool === false && nextScheduleId === null) raise(SqlState.invalidParameter, 'schedule_required_for_school_day')
  const settings = getSchoolYearSettings(ctx)
  const schedule = nextScheduleId === null ? undefined : ctx.db.get<{ campus_scope: string }>(
    'SELECT campus_scope FROM bell_schedule_definitions WHERE id = ? AND archived_at IS NULL', nextScheduleId,
  )
  if (nextScheduleId !== null && !schedule) raise(SqlState.notFound, 'bell_schedule_not_found')

  let changedCount = 0
  for (const targetDate of schoolDates as (string | null)[]) {
    if (targetDate !== null && (targetDate < settings.school_year_start || targetDate > settings.school_year_end)) {
      raise(SqlState.invalidParameter, 'school_day_outside_configured_year')
    }
    for (const rawCampus of campuses as (string | null)[]) {
      const campus = rawCampus === null ? null : pgUpper(rawCampus)
      if (campus !== null && campus !== 'NAI' && campus !== 'NASH') raise(SqlState.invalidParameter, 'invalid_school_day_campus')
      if (schedule && campus !== null && schedule.campus_scope !== 'BOTH' && schedule.campus_scope !== campus) {
        raise(SqlState.invalidParameter, 'bell_schedule_campus_mismatch')
      }
      if (targetDate === null) notNullViolation('school_day_assignments', 'school_date')
      if (campus === null) notNullViolation('school_day_assignments', 'campus')
      if (nextNoSchool === null) notNullViolation('school_day_assignments', 'no_school')
      const now = ctx.clock()
      ctx.db.run(
        `INSERT INTO school_day_assignments
           (school_date, campus, day_type, no_school, schedule_id, source, manual_locked, evidence, updated_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 'manual', 1, 'Assigned manually in ScheduleShare', ?, ?, ?)
         ON CONFLICT (school_date, campus) DO UPDATE
         SET day_type = excluded.day_type, no_school = excluded.no_school, schedule_id = excluded.schedule_id, source = 'manual',
             manual_locked = 1, evidence = excluded.evidence, sync_run_id = NULL, updated_by = excluded.updated_by, updated_at = excluded.updated_at`,
        targetDate, campus, nextDayType, nextNoSchool, nextScheduleId, actorId, now, now,
      )
      changedCount += 1
    }
  }
  writeEventLog(ctx, {
    category: 'admin', name: 'school_days_assigned', actorId, subjectId: null, targetType: 'school_calendar', targetId: null,
    result: 'succeeded', metadata: { date_count: (schoolDates as unknown[]).length, campuses, row_count: changedCount },
  })
  return changedCount
}

/** `private.admin_clear_school_day_overrides(school_dates, campuses)`: deletes assignments so the days fall back to the default. */
export function adminClearSchoolDayOverrides(ctx: Ctx, schoolDates: (string | null)[] | null, campuses: (string | null)[] | null): number {
  const actorId = requireAdmin(ctx)
  assertBulkBounds(schoolDates, campuses)
  const { changes } = ctx.db.run(
    `DELETE FROM school_day_assignments
     WHERE school_date IN (SELECT value FROM json_each(?)) AND campus IN (SELECT value FROM json_each(?))`,
    JSON.stringify(schoolDates), JSON.stringify(campuses),
  )
  writeEventLog(ctx, {
    category: 'admin', name: 'school_day_overrides_cleared', actorId, subjectId: null, targetType: 'school_calendar',
    targetId: null, result: 'succeeded', metadata: { row_count: changes },
  })
  return changes
}

/** `private.admin_unlock_school_day_overrides(school_dates, campuses)`: lets the newsletter sync manage locked days again. */
export function adminUnlockSchoolDayOverrides(ctx: Ctx, schoolDates: (string | null)[] | null, campuses: (string | null)[] | null): number {
  const actorId = requireAdmin(ctx)
  assertBulkBounds(schoolDates, campuses)
  const { changes } = ctx.db.run(
    `UPDATE school_day_assignments SET manual_locked = 0, updated_by = ?, updated_at = ?
     WHERE school_date IN (SELECT value FROM json_each(?)) AND campus IN (SELECT value FROM json_each(?)) AND manual_locked = 1`,
    actorId, ctx.clock(), JSON.stringify(schoolDates), JSON.stringify(campuses),
  )
  writeEventLog(ctx, {
    category: 'admin', name: 'school_day_overrides_unlocked', actorId, subjectId: null, targetType: 'school_calendar',
    targetId: null, result: 'succeeded', metadata: { row_count: changes },
  })
  return changes
}

// ------------------------------------------------------------ sync history

const SYNC_RUN_JSON_COLUMNS = ['raw_gemini_json', 'validated_extraction', 'evidence', 'applied_dates', 'skipped_dates'] as const

/** `private.admin_list_bell_schedule_sync_runs(requested_limit)`: newest first. */
export function adminListBellScheduleSyncRuns(ctx: Ctx, requestedLimit: number | null): Record<string, unknown>[] {
  requireAdmin(ctx)
  if (requestedLimit === null || requestedLimit < 1 || requestedLimit > 50) raise(SqlState.invalidParameter, 'sync_history_limit_out_of_bounds')
  const rows = ctx.db.all<Record<string, unknown>>(
    `SELECT id, trigger_type, status, actor_id, model_id, source_hash, source_section, raw_gemini_json, validated_extraction,
       evidence, applied_dates, skipped_dates, error_message, timing_ms, created_at, completed_at
     FROM bell_schedule_sync_runs ORDER BY created_at DESC LIMIT ?`,
    requestedLimit,
  )
  return rows.map((row) => {
    const shaped: Record<string, unknown> = { ...row }
    for (const column of SYNC_RUN_JSON_COLUMNS) shaped[column] = fromJson(row[column])
    return shaped
  })
}

import type { Ctx } from '../../core/context'
import { raise, SqlState } from '../../core/errors'
import { requireActiveUser } from '../../core/guards'
import { pgUpper, trimSpaces } from '../../core/normalize'
import { bool } from '../../core/values'
import { dateSeries, isWeekend } from './localTime'
import { bellScheduleJsonCache, getSchoolYearSettings, type BellScheduleJson } from './schoolYear'

/**
 * The bell schedule as students and visitors see it: one entry per calendar
 * day with the campus's day type and the bell schedule that applies.
 */

export interface SchoolDayAssignmentRow {
  school_date: string
  campus: string
  day_type: string | null
  no_school: number
  schedule_id: string | null
  source: string
  manual_locked: number
  evidence: string | null
  sync_run_id: string | null
  updated_by: string | null
  created_at: string
  updated_at: string
}

export interface SchoolDayContext {
  date: string
  campus: string
  day_type: string | null
  semester: 'semester_1' | 'semester_2'
  no_school: boolean
  source: string
  schedule: BellScheduleJson | null
}

/** The assignment rows of one campus between two dates, keyed by date. */
export function assignmentsByDate(ctx: Ctx, campus: string, firstDate: string, lastDate: string): Map<string, SchoolDayAssignmentRow> {
  const rows = ctx.db.all<SchoolDayAssignmentRow>(
    'SELECT * FROM school_day_assignments WHERE campus = ? AND school_date >= ? AND school_date <= ?',
    campus, firstDate, lastDate,
  )
  return new Map(rows.map((row) => [row.school_date, row]))
}

/** `private.get_bell_schedule_window(start_date, requested_days, requested_campus)`. */
export function getBellScheduleWindow(ctx: Ctx, startDate: string | null, requestedDays: number | null, requestedCampus: string | null): SchoolDayContext[] {
  const campusKey = pgUpper(trimSpaces(requestedCampus ?? ''))
  if (startDate === null || requestedDays === null || requestedDays < 1 || requestedDays > 21) {
    raise(SqlState.invalidParameter, 'bell_schedule_window_out_of_bounds')
  }
  if (campusKey !== 'NAI' && campusKey !== 'NASH') raise(SqlState.invalidParameter, 'invalid_bell_schedule_campus')

  const settings = getSchoolYearSettings(ctx)
  const days = dateSeries(startDate, requestedDays)
  const assignments = assignmentsByDate(ctx, campusKey, days[0], days[days.length - 1])
  const scheduleJson = bellScheduleJsonCache(ctx)

  return days.map((date) => {
    const assignment = assignments.get(date)
    const outsideYear = date < settings.school_year_start || date > settings.school_year_end
    const weekend = isWeekend(date)
    const assignedNoSchool = assignment ? bool(assignment.no_school) === true : false
    return {
      date,
      campus: campusKey,
      day_type: assignment?.day_type ?? null,
      semester: date >= settings.semester_2_start ? 'semester_2' : 'semester_1',
      no_school: outsideYear || weekend || assignedNoSchool,
      source: assignment?.source ?? 'default',
      schedule: outsideYear || weekend || assignedNoSchool
        ? null
        : scheduleJson(assignment?.schedule_id ?? settings.default_schedule_id),
    }
  })
}

/**
 * `private.get_my_bell_schedule_window(start_date, requested_days)`: the
 * caller's campus is derived from their grade on the server (9-10: NAI,
 * otherwise NASH).
 */
export function getMyBellScheduleWindow(ctx: Ctx, startDate: string | null, requestedDays: number | null): SchoolDayContext[] {
  const actorId = requireActiveUser(ctx)
  const grade = ctx.db.value<number | null>('SELECT grade FROM profiles WHERE id = ?', actorId) ?? null
  // `actor_grade not in (9, 10, 11, 12)` is NULL for a NULL grade, so an account without a grade is not rejected and falls back to NASH.
  if (grade !== null && ![9, 10, 11, 12].includes(grade)) raise(SqlState.invalidParameter, 'profile_grade_required')
  const campus = grade === 9 || grade === 10 ? 'NAI' : 'NASH'
  return getBellScheduleWindow(ctx, startDate, requestedDays, campus)
}

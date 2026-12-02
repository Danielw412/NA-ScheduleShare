import type { ScenarioBackend } from '../support/scenario'

/** Seeded built-in schedule ids (`0003_seed.ts`, from the original migrations). */
export const SCHEDULE = {
  regular: 'b1000000-0000-4000-8000-000000000001',
  twoHourDelay: 'b1000000-0000-4000-8000-000000000002',
  halfDay: 'b1000000-0000-4000-8000-000000000003',
  nashEarlyDismissal: 'b1000000-0000-4000-8000-000000000004',
  naiEarlyDismissal: 'b1000000-0000-4000-8000-000000000005',
} as const

export interface BellBlock {
  id: string
  position: number
  kind: string
  label: string
  period_number: number | null
  start_time: string
  end_time: string
}

export interface BellSchedule {
  id: string
  schedule_key: string
  display_name: string
  campus_scope: string
  warning_time: string | null
  is_builtin: boolean
  archived_at: string | null
  blocks: BellBlock[]
}

export interface WindowDay {
  date: string
  campus: string
  day_type: string | null
  semester: string
  no_school: boolean
  source: string
  schedule: BellSchedule | null
}

export interface AdminDay {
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

/** Admin activity rows (bell events are all in the `admin` category). */
export const ADMIN_EVENTS = {
  pg: `select event_type, log_category, actor_user_id, subject_user_id, target_type, target_id, result, metadata
       from public.event_logs where log_category = 'admin' and event_type <> 'redundant_logs_pruned' order by created_at, event_type`,
  sqlite: `select event_type, log_category, actor_user_id, subject_user_id, target_type, target_id, result, metadata
           from event_logs where log_category = 'admin' and event_type <> 'redundant_logs_pruned' order by created_at, event_type`,
}

export const SCHOOL_DAYS = {
  pg: `select school_date::text as school_date, campus, day_type, no_school::int as no_school, schedule_id, source,
         manual_locked::int as manual_locked, evidence, sync_run_id, updated_by
       from private.school_day_assignments order by school_date, campus`,
  sqlite: `select school_date, campus, day_type, no_school, schedule_id, source, manual_locked, evidence, sync_run_id, updated_by
           from school_day_assignments order by school_date, campus`,
}

/** The school-local (America/New_York) calendar date of an instant, computed independently of the port. */
export function easternDate(instant: Date): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' }).format(instant)
}

/** The school-local hour and minute of an instant. */
export function easternHourMinute(instant: Date): { hour: number; minute: number } {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(instant)
  return { hour: Number(parts.find((part) => part.type === 'hour')?.value), minute: Number(parts.find((part) => part.type === 'minute')?.value) }
}

export function shiftDate(date: string, days: number): string {
  const value = new Date(`${date}T00:00:00Z`)
  value.setUTCDate(value.getUTCDate() + days)
  return value.toISOString().slice(0, 10)
}

/** Widens the configured school year so it contains `today ± 40` days (as the pgTAP suite did around the current date). */
export async function widenSchoolYearAround(backend: ScenarioBackend, today: string): Promise<void> {
  await backend.sql({
    pg: `update private.school_year_settings set school_year_start = least(school_year_start, $1::date), school_year_end = greatest(school_year_end, $2::date) where singleton`,
    sqlite: `update school_year_settings set school_year_start = min(school_year_start, ?), school_year_end = max(school_year_end, ?) where singleton = 1`,
  }, [shiftDate(today, -40), shiftDate(today, 40)])
}

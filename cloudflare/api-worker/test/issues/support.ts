import type { ScenarioBackend } from '../support/scenario'

/** Shared fixtures and table views for the issue-tracking scenarios. */

export const ISSUES = {
  pg: `select fingerprint, source, level, title, culprit, status, event_count::int as event_count, user_count,
         first_release, last_release, environment, (regressed_at is not null)::int as regressed,
         (resolved_at is not null)::int as resolved, resolved_by
       from private.app_issues order by fingerprint`,
  sqlite: `select fingerprint, source, level, title, culprit, status, event_count, user_count,
             first_release, last_release, environment, (regressed_at is not null) as regressed,
             (resolved_at is not null) as resolved, resolved_by
           from app_issues order by fingerprint`,
}

export const EVENTS = {
  pg: `select e.event_id, i.fingerprint, e.user_id, e.level, e.message, e.exception_type, e.stacktrace, e.breadcrumbs, e.tags, e.context
       from private.app_issue_events e join private.app_issues i on i.id = e.issue_id order by e.event_id`,
  sqlite: `select e.event_id, i.fingerprint, e.user_id, e.level, e.message, e.exception_type, e.stacktrace, e.breadcrumbs, e.tags, e.context
           from app_issue_events e join app_issues i on i.id = e.issue_id order by e.event_id`,
}

export const AFFECTED_USERS = {
  pg: `select i.fingerprint, u.user_id from private.app_issue_users u join private.app_issues i on i.id = u.issue_id order by i.fingerprint, u.user_id`,
  sqlite: `select i.fingerprint, u.user_id from app_issue_users u join app_issues i on i.id = u.issue_id order by i.fingerprint, u.user_id`,
}

/** Budget use per scope, summed over windows so a scenario that crosses a minute boundary still compares equal. */
export const WINDOWS = {
  pg: `select scope, sum(event_count)::int as event_count from private.app_issue_ingest_windows group by scope order by scope`,
  sqlite: `select scope, sum(event_count) as event_count from app_issue_ingest_windows group by scope order by scope`,
}

export const ISSUE_EVENT_LOG = {
  pg: `select event_type, log_category, actor_user_id, subject_user_id, target_type, target_id, result, metadata
       from public.event_logs where event_type like 'app_issue%' order by created_at, event_type`,
  sqlite: `select event_type, log_category, actor_user_id, subject_user_id, target_type, target_id, result, metadata
           from event_logs where event_type like 'app_issue%' order by created_at, event_type`,
}

export interface IssueRow {
  fingerprint: string
  source: string
  level: string
  title: string
  culprit: string | null
  status: string
  event_count: number
  user_count: number
  first_release: string | null
  last_release: string | null
  environment: string | null
  regressed: number
  resolved: number
  resolved_by: string | null
}

export interface EventRow {
  event_id: string
  fingerprint: string
  user_id: string | null
  level: string
  message: string
  exception_type: string | null
  stacktrace: Record<string, unknown>[]
  breadcrumbs: Record<string, unknown>[]
  tags: Record<string, unknown>
  context: Record<string, unknown>
}

/** A 32-hex-digit event id built from a short tag, e.g. `eventId('a1')`. */
export function eventId(tag: string): string {
  return tag.padStart(32, '0')
}

/** The smallest valid report; `extra` adds or overrides fields. */
export function report(fingerprint: string, id: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { event_id: id, fingerprint, level: 'error', message: 'Something failed', ...extra }
}

type WindowUnit = 'minute' | 'hour' | 'day'

const SQLITE_WINDOW: Record<WindowUnit, string> = {
  minute: `strftime('%Y-%m-%dT%H:%M:00.000Z', 'now', '+' || value || ' minutes')`,
  hour: `strftime('%Y-%m-%dT%H:00:00.000Z', 'now', '+' || value || ' hours')`,
  day: `strftime('%Y-%m-%dT00:00:00.000Z', 'now', '+' || value || ' days')`,
}

/**
 * Sets the count of an ingest budget for the current and the next window, so
 * the budget is in the stated state even if the scenario crosses a boundary.
 */
export async function setBudget(backend: ScenarioBackend, scope: string, unit: WindowUnit, count: number): Promise<void> {
  await backend.sql({
    pg: `insert into private.app_issue_ingest_windows (window_start, scope, event_count)
         select date_trunc('${unit}', now()) + n * interval '1 ${unit}', $1, $2 from generate_series(0, 1) n
         on conflict (window_start, scope) do update set event_count = excluded.event_count`,
    sqlite: `insert into app_issue_ingest_windows (window_start, scope, event_count)
             select ${SQLITE_WINDOW[unit]}, ?, ? from json_each('[0,1]') where true
             on conflict (window_start, scope) do update set event_count = excluded.event_count`,
  }, [scope, count])
}

/** Waits for a new minute when fewer than 20 seconds are left, so per-minute counts stay in one window. */
export async function startOfFreshMinute(): Promise<void> {
  const seconds = new Date().getUTCSeconds()
  if (seconds >= 40) await new Promise((resolve) => setTimeout(resolve, (61 - seconds) * 1000))
}

/**
 * Runs `private.prune_app_issues()`. On the oracle it is a `private` function
 * only the database owner can run, so it cannot be called by RPC name; the
 * port exposes it to the server-side caller. The port's call is therefore
 * left out of the comparison; the resulting tables are compared instead.
 */
export async function pruneAppIssues(backend: ScenarioBackend): Promise<void> {
  if (backend.kind === 'oracle') {
    await backend.sql({ pg: 'select private.prune_app_issues()', sqlite: 'select 1' })
  } else {
    await backend.service.rpc('prune_app_issues', {}, { compare: false })
  }
}

/** Moves a timestamp column back by a number of days. */
export async function backdate(backend: ScenarioBackend, table: 'app_issue_events' | 'app_issues', column: string, key: string, value: string, days: number): Promise<void> {
  await backend.sql({
    pg: `update private.${table} set ${column} = now() - interval '${days} days' where ${key} = $1`,
    sqlite: `update ${table} set ${column} = strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-${days} days') where ${key} = ?`,
  }, [value])
}

import { addSeconds, SECONDS, type Ctx } from '../../core/context'
import { raise, SqlState } from '../../core/errors'
import { writeEventLog } from '../../core/eventLog'
import { isSuperAdmin, requireAdmin } from '../../core/guards'
import { trimSpaces } from '../../core/normalize'
import { bool, fromJson } from '../../core/values'
import { ilike, leftChars, pgLower } from './jsonb'

/** Administrator triage of the issue store, and its retention. */

interface IssueRecord {
  id: string
  fingerprint: string
  source: string
  level: string
  title: string
  culprit: string | null
  status: string
  event_count: number
  user_count: number
  first_seen_at: string
  last_seen_at: string
  first_release: string | null
  last_release: string | null
  environment: string | null
  regressed_at: string | null
  resolved_at: string | null
}

const ISSUE_COLUMNS = `id, fingerprint, source, level, title, culprit, status, event_count, user_count, first_seen_at,
  last_seen_at, first_release, last_release, environment, regressed_at, resolved_at`

export interface AppIssueSummary {
  id: string
  fingerprint: string
  source: string
  level: string
  title: string
  culprit: string | null
  status: string
  event_count: number
  user_count: number
  first_seen_at: string
  last_seen_at: string
  first_release: string | null
  last_release: string | null
  environment: string | null
  regressed_at: string | null
  total_count: number
}

/** `public.admin_list_app_issues(p_status, p_search, p_limit, p_offset)`: one page of issues, most recently seen first. */
export function adminListAppIssues(ctx: Ctx, status: string | null, search: string | null, limit: number | null, offset: number | null): AppIssueSummary[] {
  const searchText = leftChars(trimSpaces(search ?? ''), 100)
  requireAdmin(ctx)
  // A NULL status passes the original `not in` check and then matches no row.
  if (status !== null && !['open', 'resolved', 'ignored', 'all'].includes(status)) raise(SqlState.invalidParameter, 'invalid_issue_status')
  if (status === null) return []
  const rows = ctx.db.all<IssueRecord>(
    `SELECT ${ISSUE_COLUMNS} FROM app_issues WHERE (? = 'all' OR status = ?) ORDER BY last_seen_at DESC, id`,
    status, status,
  )
  // Case-insensitive matching follows Postgres `ILIKE` (Unicode case folding, `%`/`_` wildcards in the search text).
  const matching = searchText === '' ? rows : rows.filter((row) => {
    const pattern = `%${searchText}%`
    return ilike(row.title, pattern) || (row.culprit !== null && ilike(row.culprit, pattern)) || row.fingerprint === pgLower(searchText)
  })
  const pageSize = Math.max(1, Math.min(limit ?? 50, 100))
  const skip = Math.max(0, offset ?? 0)
  return matching.slice(skip, skip + pageSize).map((row) => ({
    id: row.id,
    fingerprint: row.fingerprint,
    source: row.source,
    level: row.level,
    title: row.title,
    culprit: row.culprit,
    status: row.status,
    event_count: row.event_count,
    user_count: row.user_count,
    first_seen_at: row.first_seen_at,
    last_seen_at: row.last_seen_at,
    first_release: row.first_release,
    last_release: row.last_release,
    environment: row.environment,
    regressed_at: row.regressed_at,
    total_count: matching.length,
  }))
}

interface EventRecord {
  event_id: string
  level: string
  message: string
  exception_type: string | null
  user_id: string | null
  stacktrace: string
  breadcrumbs: string
  tags: string
  context: string
  created_at: string
}

/**
 * `public.admin_get_app_issue(p_issue_id)`: the issue with its ten most recent
 * sample events. Account ids on events are shown to elevated administrators only.
 */
export function adminGetAppIssue(ctx: Ctx, issueId: string | null): Record<string, unknown> {
  const actorId = requireAdmin(ctx)
  const showAccounts = isSuperAdmin(ctx, actorId)
  const issue = ctx.db.get<IssueRecord>(`SELECT ${ISSUE_COLUMNS} FROM app_issues WHERE id = ?`, issueId)
  if (!issue) raise(SqlState.notFound, 'app_issue_not_found')
  const events = ctx.db.all<EventRecord>(
    `SELECT event_id, level, message, exception_type, user_id, stacktrace, breadcrumbs, tags, context, created_at
     FROM app_issue_events WHERE issue_id = ? ORDER BY created_at DESC LIMIT 10`,
    issue.id,
  )
  return {
    ...issue,
    events: events.map((sample) => ({
      event_id: sample.event_id,
      level: sample.level,
      message: sample.message,
      exception_type: sample.exception_type,
      user_id: showAccounts ? sample.user_id : null,
      stacktrace: fromJson(sample.stacktrace),
      breadcrumbs: fromJson(sample.breadcrumbs),
      tags: fromJson(sample.tags),
      context: fromJson(sample.context),
      created_at: sample.created_at,
    })),
  }
}

/** `public.admin_find_app_issue_by_reference(p_reference)`: the issue behind an error reference (an event id prefix). */
export function adminFindAppIssueByReference(ctx: Ctx, reference: string | null): string | null {
  const normalized = pgLower(trimSpaces(reference ?? ''))
  requireAdmin(ctx)
  if (!/^[0-9a-f]{8,32}$/.test(normalized)) raise(SqlState.invalidParameter, 'invalid_error_reference')
  return ctx.db.value<string>(
    `SELECT issue_id FROM app_issue_events WHERE substr(event_id, 1, ?) = ? ORDER BY created_at DESC LIMIT 1`,
    normalized.length, normalized,
  ) ?? null
}

/** `public.admin_update_app_issue_status(p_issue_id, p_status)`: resolves, ignores, or reopens an issue. */
export function adminUpdateAppIssueStatus(ctx: Ctx, issueId: string | null, status: string | null): void {
  const actorId = requireAdmin(ctx)
  if (status !== null && !['open', 'resolved', 'ignored'].includes(status)) raise(SqlState.invalidParameter, 'invalid_issue_status')
  const previousStatus = ctx.db.value<string>('SELECT status FROM app_issues WHERE id = ?', issueId)
  if (previousStatus === undefined) raise(SqlState.notFound, 'app_issue_not_found')
  if (status === null) {
    raise(SqlState.notNull, 'null value in column "status" of relation "app_issues" violates not-null constraint')
  }
  ctx.db.run(
    `UPDATE app_issues
     SET status = ?,
         resolved_at = CASE WHEN ? = 'resolved' THEN ? END,
         resolved_by = CASE WHEN ? = 'resolved' THEN ? END,
         regressed_at = CASE WHEN ? = 'open' THEN regressed_at END
     WHERE id = ?`,
    status, status, ctx.now, status, actorId, status, issueId,
  )
  writeEventLog(ctx, {
    category: 'admin', name: 'app_issue_status_changed', actorId, subjectId: null, targetType: 'app_issue',
    targetId: issueId, result: status, metadata: { previous_status: previousStatus },
  })
}

/** `public.admin_delete_app_issue(p_issue_id)`: deletes an issue with its events and affected-account rows. */
export function adminDeleteAppIssue(ctx: Ctx, issueId: string | null): void {
  const actorId = requireAdmin(ctx)
  const deleted = ctx.db.get('DELETE FROM app_issues WHERE id = ? RETURNING title', issueId)
  if (!deleted) raise(SqlState.notFound, 'app_issue_not_found')
  writeEventLog(ctx, {
    category: 'admin', name: 'app_issue_deleted', actorId, subjectId: null, targetType: 'app_issue',
    targetId: issueId, result: 'deleted', metadata: {},
  })
}

export interface AppIssueSettings {
  ingest_enabled: boolean
  updated_at: string
}

/** `public.admin_get_app_issue_settings()`. */
export function adminGetAppIssueSettings(ctx: Ctx): AppIssueSettings[] {
  requireAdmin(ctx)
  return ctx.db.all<{ ingest_enabled: number; updated_at: string }>(
    'SELECT ingest_enabled, updated_at FROM app_issue_settings WHERE singleton = 1',
  ).map((row) => ({ ingest_enabled: bool(row.ingest_enabled) === true, updated_at: row.updated_at }))
}

/** `public.admin_set_app_issue_ingest(p_enabled)`: pauses or resumes error reporting. */
export function adminSetAppIssueIngest(ctx: Ctx, enabled: boolean | null): void {
  const actorId = requireAdmin(ctx)
  if (enabled === null) raise(SqlState.invalidParameter, 'invalid_issue_setting')
  ctx.db.run(
    'UPDATE app_issue_settings SET ingest_enabled = ?, updated_by = ?, updated_at = ? WHERE singleton = 1',
    enabled ? 1 : 0, actorId, ctx.now,
  )
  writeEventLog(ctx, {
    category: 'admin', name: 'app_issue_ingest_changed', actorId, subjectId: null, targetType: 'app_issue_settings',
    targetId: 'ingest', result: enabled ? 'enabled' : 'disabled', metadata: {},
  })
}

/**
 * `private.prune_app_issues()`: daily retention (was a pg_cron job; the
 * Worker's cron handler calls it). Anonymous browser events are kept 7 days,
 * other events 30 days, issues 90 days after they were last seen, and
 * ingest budget windows 2 days.
 */
export function pruneAppIssues(ctx: Ctx): void {
  ctx.db.run(
    `DELETE FROM app_issue_events
     WHERE user_id IS NULL AND created_at < ?
       AND issue_id IN (SELECT id FROM app_issues WHERE source = 'web')`,
    addSeconds(ctx.now, -7 * SECONDS.day),
  )
  ctx.db.run('DELETE FROM app_issue_events WHERE created_at < ?', addSeconds(ctx.now, -30 * SECONDS.day))
  ctx.db.run('DELETE FROM app_issues WHERE last_seen_at < ?', addSeconds(ctx.now, -90 * SECONDS.day))
  ctx.db.run('DELETE FROM app_issue_ingest_windows WHERE window_start < ?', addSeconds(ctx.now, -2 * SECONDS.day))
}

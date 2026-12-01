import type { Ctx } from '../../core/context'
import { raise, SqlState } from '../../core/errors'
import { writeEventLog } from '../../core/eventLog'
import { isActiveUser } from '../../core/guards'
import { truthy } from '../../core/values'
import { isJsonObject, jsonbSizeExceeds, member, pgLower } from './jsonb'
import { issueBreadcrumbs, issueContext, issueStacktrace, issueTags, issueText } from './sanitize'

/**
 * Error report ingestion: browsers (anonymous or signed in) through
 * `report_app_issue`, server code (Edge Functions, the Worker, the Schedule
 * Engine worker) through `service_report_app_issue`. Rejected reports are
 * dropped silently; budgets bound the storage any caller can consume.
 */

export type IssueSource = 'web' | 'edge_function' | 'worker' | 'schedule_engine'

const SOURCES: readonly string[] = ['web', 'edge_function', 'worker', 'schedule_engine']
const SERVICE_SOURCES: readonly string[] = ['edge_function', 'worker', 'schedule_engine']
const LEVELS: readonly string[] = ['warning', 'error', 'fatal']
const FINGERPRINT = /^[a-z0-9_-]{8,64}$/
const EVENT_ID = /^[0-9a-f]{32}$/
const SAMPLE_EVENTS_PER_ISSUE = 25

/** `date_trunc('minute' | 'hour' | 'day', now())` in UTC. */
export function truncateTimestamp(iso: string, unit: 'minute' | 'hour' | 'day'): string {
  switch (unit) {
    case 'minute': return `${iso.slice(0, 16)}:00.000Z`
    case 'hour': return `${iso.slice(0, 13)}:00:00.000Z`
    case 'day': return `${iso.slice(0, 10)}T00:00:00.000Z`
  }
}

/**
 * `private.consume_issue_budget(scope, window, maximum)`: counts one event in
 * the window and reports whether the count is still within the maximum. The
 * count grows even when the budget is exhausted.
 */
export function consumeIssueBudget(ctx: Ctx, scope: string | null, windowStart: string, maximumEvents: number): boolean {
  if (scope === null) {
    raise(SqlState.notNull, 'null value in column "scope" of relation "app_issue_ingest_windows" violates not-null constraint')
  }
  const count = ctx.db.value<number>(
    `INSERT INTO app_issue_ingest_windows (window_start, scope, event_count) VALUES (?, ?, 1)
     ON CONFLICT (window_start, scope) DO UPDATE SET event_count = event_count + 1
     RETURNING event_count`,
    windowStart, scope,
  ) as number
  return count <= maximumEvents
}

interface IssueRow {
  id: string
}

function findIssueId(ctx: Ctx, fingerprint: string): string | null {
  return ctx.db.get<IssueRow>('SELECT id FROM app_issues WHERE fingerprint = ?', fingerprint)?.id ?? null
}

function ingestEnabled(ctx: Ctx): boolean {
  const enabled = ctx.db.value<number>('SELECT ingest_enabled FROM app_issue_settings WHERE singleton = 1')
  return enabled === undefined || enabled === null ? true : truthy(enabled)
}

/**
 * `private.ingest_app_issue(event, reporter_id, event_source)`: validates and
 * sanitizes one report, groups it into an issue by fingerprint, stores it as a
 * sample event, and updates the issue's counters. Returns the issue id, or
 * null when the report was dropped.
 */
export function ingestAppIssue(ctx: Ctx, event: unknown, reporterId: string | null, source: string): string | null {
  if (!SOURCES.includes(source)) return null
  // Browser reports are untrusted and anonymous-capable, so they get a smaller size limit than server reports.
  const maximumBytes = source === 'web' ? 6144 : 16384
  if (!isJsonObject(event) || jsonbSizeExceeds(event, maximumBytes)) return null
  if (!ingestEnabled(ctx)) return null

  const fingerprintText = issueText(member(event, 'fingerprint'), 64)
  const levelText = issueText(member(event, 'level'), 10)
  const title = issueText(member(event, 'message'), 300)
  const identifierText = issueText(member(event, 'event_id'), 32)
  const fingerprint = fingerprintText === null ? null : pgLower(fingerprintText)
  const level = levelText === null ? null : pgLower(levelText)
  const eventId = identifierText === null ? null : pgLower(identifierText)
  if (fingerprint === null || !FINGERPRINT.test(fingerprint)
    || level === null || !LEVELS.includes(level)
    || title === null
    || eventId === null || !EVENT_ID.test(eventId)) {
    return null
  }

  const context = issueContext(member(event, 'context')) ?? {}
  const release = typeof context.release === 'string' ? context.release : null
  const environment = typeof context.environment === 'string' ? context.environment : null

  let issueId = findIssueId(ctx, fingerprint)
  let isNewIssue = false
  if (issueId === null) {
    // Separate budgets, so browser spam can never starve server reports.
    if (!consumeIssueBudget(
      ctx,
      source === 'web' ? 'new_issue:web' : 'new_issue:server',
      truncateTimestamp(ctx.now, 'hour'),
      source === 'web' ? 40 : 60,
    )) {
      return null
    }
    issueId = ctx.newId()
    ctx.db.run(
      `INSERT INTO app_issues (id, fingerprint, source, level, title, culprit, status, event_count, user_count,
         first_seen_at, last_seen_at, first_release, last_release, environment)
       VALUES (?, ?, ?, ?, ?, ?, 'open', 0, 0, ?, ?, ?, ?, ?)`,
      issueId, fingerprint, source, level, title, issueText(member(event, 'culprit'), 300),
      ctx.now, ctx.now, release, release, environment,
    )
    isNewIssue = true
  }

  // Row detection uses RETURNING: Durable Object write counts include index writes.
  const inserted = ctx.db.get(
    `INSERT INTO app_issue_events (id, issue_id, event_id, user_id, level, message, exception_type,
       stacktrace, breadcrumbs, tags, context, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (event_id) DO NOTHING
     RETURNING id`,
    ctx.newId(), issueId, eventId, reporterId, level,
    issueText(member(event, 'message'), 500) ?? title,
    issueText(member(event, 'exception_type'), 120),
    JSON.stringify(issueStacktrace(member(event, 'stacktrace'))),
    JSON.stringify(issueBreadcrumbs(member(event, 'breadcrumbs'))),
    JSON.stringify(issueTags(member(event, 'tags'))),
    JSON.stringify(context),
    ctx.now,
  )
  // A retried report: the event is already stored.
  if (inserted === undefined) return issueId

  let addedUser = 0
  if (reporterId !== null) {
    const added = ctx.db.get(
      'INSERT INTO app_issue_users (issue_id, user_id) VALUES (?, ?) ON CONFLICT DO NOTHING RETURNING user_id',
      issueId, reporterId,
    )
    addedUser = added === undefined ? 0 : 1
  }

  // A new occurrence of a resolved issue is a regression: reopen it.
  ctx.db.run(
    `UPDATE app_issues
     SET event_count = event_count + 1,
         user_count = user_count + ?,
         last_seen_at = ?,
         last_release = coalesce(?, last_release),
         level = CASE WHEN ? = 'fatal' OR (? = 'error' AND level = 'warning') THEN ? ELSE level END,
         status = CASE WHEN status = 'resolved' THEN 'open' ELSE status END,
         regressed_at = CASE WHEN status = 'resolved' THEN ? ELSE regressed_at END,
         resolved_at = CASE WHEN status = 'resolved' THEN NULL ELSE resolved_at END,
         resolved_by = CASE WHEN status = 'resolved' THEN NULL ELSE resolved_by END
     WHERE id = ?`,
    addedUser, ctx.now, release, level, level, level, ctx.now, issueId,
  )

  // Keep the most recent sample events per issue.
  ctx.db.run(
    `DELETE FROM app_issue_events
     WHERE id IN (
       SELECT sample.id FROM app_issue_events sample
       WHERE sample.issue_id = ?
       ORDER BY sample.created_at DESC, sample.id
       LIMIT -1 OFFSET ?
     )`,
    issueId, SAMPLE_EVENTS_PER_ISSUE,
  )

  // Server-side issues are rare and worth an event-log line; browser issues
  // are not logged there, so anonymous reports cannot flood the event log.
  if (isNewIssue && source !== 'web') {
    writeEventLog(ctx, {
      category: 'admin', name: 'app_issue_created', actorId: null, subjectId: null,
      targetType: 'app_issue', targetId: issueId, result: level, metadata: { source, fingerprint },
    })
  }
  return issueId
}

/**
 * `public.report_app_issue(p_event)`: a browser report. Per-account and
 * shared anonymous limits, then hourly and daily ceilings (anonymous and
 * signed-in counted separately), so total storage stays bounded under abuse:
 * at most 2,000 browser events a day. Never fails for a dropped report.
 */
export function reportAppIssue(ctx: Ctx, event: unknown): void {
  const actorId = ctx.userId
  const minuteStart = truncateTimestamp(ctx.now, 'minute')
  const dayStart = truncateTimestamp(ctx.now, 'day')
  if (actorId !== null) {
    if (!isActiveUser(ctx, actorId)) return
    if (!consumeIssueBudget(ctx, `user:${actorId}`, minuteStart, 10)) return
    if (!consumeIssueBudget(ctx, 'web:signed_in:day', dayStart, 1500)) return
  } else {
    if (!consumeIssueBudget(ctx, 'anonymous', minuteStart, 30)) return
    if (!consumeIssueBudget(ctx, 'web:anonymous:day', dayStart, 500)) return
  }
  if (!consumeIssueBudget(ctx, 'web', truncateTimestamp(ctx.now, 'hour'), 300)) return
  ingestAppIssue(ctx, event, actorId, 'web')
}

/**
 * `public.service_report_app_issue(p_event, p_source, p_user_id)`: a report
 * from server code. Also called in-process by the Worker's own error
 * reporting. The account id is kept only when that account exists.
 */
export function serviceReportAppIssue(ctx: Ctx, event: unknown, source: string | null, userId: string | null): string | null {
  const reporter = userId !== null && ctx.db.get('SELECT 1 FROM profiles WHERE id = ?', userId) !== undefined ? userId : null
  // A NULL source passed the original `not in` check and failed on the budget row instead.
  if (source !== null && !SERVICE_SOURCES.includes(source)) raise(SqlState.invalidParameter, 'invalid_issue_source')
  if (!consumeIssueBudget(ctx, source === null ? null : `service:${source}`, truncateTimestamp(ctx.now, 'minute'), 120)) {
    return null
  }
  return ingestAppIssue(ctx, event, reporter, source as string)
}

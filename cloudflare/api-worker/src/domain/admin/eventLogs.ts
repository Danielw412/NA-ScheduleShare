import { addSeconds, SECONDS, type Ctx } from '../../core/context'
import { raise, SqlState } from '../../core/errors'
import { writeEventLog } from '../../core/eventLog'
import { requireSuperAdmin } from '../../core/guards'
import { pgLower, pgUpper, trimSpaces } from '../../core/normalize'
import { fromJson } from '../../core/values'
import { compileLike } from '../access/text'

/** The protected activity log: listing, paging, permanent deletion, and the activity summary (elevated administrators only). */

export interface EventLogFilters {
  category: string | null
  event: string | null
  user: string | null
  target: string | null
  createdFrom: string | null
  createdTo: string | null
  result: string | null
}

export interface EventLogRecord {
  id: string
  log_category: string
  event_type: string
  actor_user_id: string | null
  actor_name: string | null
  subject_user_id: string | null
  subject_name: string | null
  target_type: string | null
  target_id: string | null
  result: string | null
  metadata: unknown
  created_at: string
}

type EventLogRow = Omit<EventLogRecord, 'metadata'>

/** `nullif(trim(value), '')`. */
function trimmedOrNull(value: string | null): string | null {
  if (value === null) return null
  const trimmed = trimSpaces(value)
  return trimmed === '' ? null : trimmed
}

/** `value ilike '%' || needle || '%'`; NULL never matches. */
function containsILike(needle: string): (value: string | null) => boolean {
  const matches = compileLike(`%${pgLower(needle)}%`)
  return (value) => value !== null && matches(pgLower(value))
}

/**
 * The `ilike` part of the shared `WHERE` clause, evaluated in TypeScript:
 * user-supplied `%`/`_` stay wildcards, which SQLite `LIKE` (ASCII-only case
 * folding, 50-byte patterns) cannot reproduce.
 */
function textFilter(filters: EventLogFilters): (row: EventLogRow) => boolean {
  const userFilter = trimmedOrNull(filters.user)
  const eventFilter = filters.event === null || trimSpaces(filters.event) === '' ? null : containsILike(trimSpaces(filters.event))
  const userName = userFilter === null ? null : containsILike(userFilter)
  const target = filters.target === null || trimSpaces(filters.target) === '' ? null : containsILike(trimSpaces(filters.target))
  return (row) => (eventFilter === null || eventFilter(row.event_type))
    && (userName === null || userName(row.actor_name) || userName(row.subject_name)
      || row.actor_user_id === userFilter || row.subject_user_id === userFilter)
    && (target === null || target(row.target_id) || target(row.target_type))
}

/**
 * The rows matching the shared `WHERE` clause of `list_event_logs`,
 * `list_event_logs_page` and `delete_event_logs`, newest first
 * (`order by created_at desc, id desc`; SQLite `BINARY` order is the code
 * point order of the original `C` collation). Metadata is read separately,
 * only for the rows returned.
 */
function filteredLogs(ctx: Ctx, filters: EventLogFilters): EventLogRow[] {
  return ctx.db.all<EventLogRow>(
    `SELECT id, log_category, event_type, actor_user_id, actor_name, subject_user_id, subject_name,
            target_type, target_id, result, created_at
     FROM event_logs
     WHERE (? = '' OR log_category = ?)
       AND created_at >= ? AND created_at <= ?
       AND (? = '' OR result = ?)
     ORDER BY created_at DESC, id DESC`,
    // NULL filters are bound as their no-op equivalents.
    filters.category ?? '', filters.category ?? '', filters.createdFrom ?? '', filters.createdTo ?? '￿',
    filters.result ?? '', filters.result ?? '',
  ).filter(textFilter(filters))
}

function withMetadata(ctx: Ctx, rows: EventLogRow[]): EventLogRecord[] {
  if (rows.length === 0) return []
  const metadata = new Map(ctx.db.all<{ id: string; metadata: string }>(
    'SELECT id, metadata FROM event_logs WHERE id IN (SELECT value FROM json_each(?))', JSON.stringify(rows.map((row) => row.id)),
  ).map((row) => [row.id, fromJson(row.metadata)]))
  return rows.map((row) => ({ ...row, metadata: metadata.get(row.id) ?? null }))
}

/** `greatest(1, least(coalesce(limit, fallback), 250))` and `greatest(0, coalesce(offset, 0))`. */
function pageBounds(rowLimit: number | null, rowOffset: number | null, fallbackLimit: number): { limit: number; offset: number } {
  return { limit: Math.max(1, Math.min(rowLimit ?? fallbackLimit, 250)), offset: Math.max(0, rowOffset ?? 0) }
}

function accessMetadata(filters: EventLogFilters): Record<string, unknown> {
  return {
    category_filter: filters.category,
    event_filter: trimmedOrNull(filters.event),
    user_filter_used: trimmedOrNull(filters.user) !== null,
    target_filter_used: trimmedOrNull(filters.target) !== null,
  }
}

/** `private.list_event_logs`: one page of matching log rows, newest first. Viewing is itself logged. */
export function listEventLogs(ctx: Ctx, filters: EventLogFilters, rowLimit: number | null, rowOffset: number | null): EventLogRecord[] {
  const actorId = requireSuperAdmin(ctx)
  writeEventLog(ctx, {
    category: 'admin', name: 'audit_logs_accessed', actorId, subjectId: null, targetType: 'event_logs', targetId: null,
    result: 'succeeded', metadata: accessMetadata(filters),
  })
  const { limit, offset } = pageBounds(rowLimit, rowOffset, 100)
  return withMetadata(ctx, filteredLogs(ctx, filters).slice(offset, offset + limit))
}

export interface EventLogPage {
  total_count: number
  logs: EventLogRecord[]
}

/** `private.list_event_logs_page`: a page of matching rows with the total count. Only the first page is logged as an access. */
export function listEventLogsPage(ctx: Ctx, filters: EventLogFilters, rowLimit: number | null, rowOffset: number | null): EventLogPage {
  const actorId = requireSuperAdmin(ctx)
  const { limit, offset } = pageBounds(rowLimit, rowOffset, 50)
  if (offset === 0) {
    writeEventLog(ctx, {
      category: 'admin', name: 'audit_logs_accessed', actorId, subjectId: null, targetType: 'event_logs', targetId: null,
      result: 'succeeded', metadata: { ...accessMetadata(filters), page_size: limit },
    })
  }
  const rows = filteredLogs(ctx, filters)
  return { total_count: rows.length, logs: withMetadata(ctx, rows.slice(offset, offset + limit)) }
}

/** `private.delete_event_log`: permanently deletes one row, confirmed by `DELETE LOG <first 8 hex digits>`. */
export function deleteEventLog(ctx: Ctx, logId: string | null, confirmation: string | null): void {
  const actorId = requireSuperAdmin(ctx)
  // A NULL id or confirmation makes the comparison NULL, which does not raise.
  const expected = logId === null ? null : `DELETE LOG ${pgUpper(logId.replace(/-/g, '').slice(0, 8))}`
  if (confirmation !== null && expected !== null && confirmation !== expected) {
    raise(SqlState.invalidParameter, 'log_deletion_confirmation_mismatch')
  }
  const deletedType = logId === null ? undefined : ctx.db.value<string>('DELETE FROM event_logs WHERE id = ? RETURNING event_type', logId)
  if (deletedType === undefined || logId === null) raise(SqlState.notFound, 'log_not_found')
  writeEventLog(ctx, {
    category: 'admin', name: 'log_permanently_deleted', actorId, subjectId: null, targetType: 'event_log', targetId: logId,
    result: 'succeeded', metadata: { deleted_event_type: deletedType },
  })
}

const DELETE_LOGS_CONFIRMATION = 'DELETE FILTERED LOGS PERMANENTLY'

/** `private.delete_event_logs`: permanently deletes every matching row and returns how many were removed. */
export function deleteEventLogs(ctx: Ctx, filters: EventLogFilters, confirmation: string | null): number {
  const actorId = requireSuperAdmin(ctx)
  if (confirmation !== null && confirmation !== DELETE_LOGS_CONFIRMATION) raise(SqlState.invalidParameter, 'log_deletion_confirmation_mismatch')
  const ids = filteredLogs(ctx, filters).map((row) => row.id)
  const removedCount = ids.length === 0 ? 0 : ctx.db.run('DELETE FROM event_logs WHERE id IN (SELECT value FROM json_each(?))', JSON.stringify(ids)).changes
  writeEventLog(ctx, {
    category: 'admin', name: 'logs_permanently_deleted', actorId, subjectId: null, targetType: 'event_logs', targetId: null,
    result: 'succeeded',
    metadata: {
      deleted_count: removedCount,
      category_filter: filters.category,
      event_filter_used: trimmedOrNull(filters.event) !== null,
      user_filter_used: trimmedOrNull(filters.user) !== null,
      target_filter_used: trimmedOrNull(filters.target) !== null,
      created_from: filters.createdFrom,
      created_to: filters.createdTo,
      result_filter: filters.result,
    },
  })
  return removedCount
}

export interface ActivitySummary {
  total_users: number
  daily_active_users: number
  weekly_active_users: number
  schedule_imports: number
  schedules_shared: number
  access_requests: number
}

/** `private.get_activity_summary`: account and activity totals. */
export function getActivitySummary(ctx: Ctx): ActivitySummary[] {
  requireSuperAdmin(ctx)
  const row = ctx.db.get<ActivitySummary>(
    `SELECT
       (SELECT count(*) FROM profiles) AS total_users,
       (SELECT count(*) FROM profiles WHERE last_active_at >= ?) AS daily_active_users,
       (SELECT count(*) FROM profiles WHERE last_active_at >= ?) AS weekly_active_users,
       coalesce((SELECT sum(schedule_import_count) FROM user_activity_metrics), 0) AS schedule_imports,
       coalesce((SELECT sum(share_button_press_count) FROM user_activity_metrics), 0) AS schedules_shared,
       coalesce((SELECT sum(schedule_access_request_count) FROM user_activity_metrics), 0) AS access_requests`,
    addSeconds(ctx.now, -SECONDS.day), addSeconds(ctx.now, -7 * SECONDS.day),
  ) as ActivitySummary
  return [row]
}

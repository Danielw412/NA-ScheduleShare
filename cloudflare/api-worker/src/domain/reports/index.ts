import { SECONDS, type Ctx } from '../../core/context'
import { raise, SqlState } from '../../core/errors'
import { writeAudit } from '../../core/eventLog'
import { isAdmin, requireActiveUser, requireAdmin } from '../../core/guards'
import { blankToNull, charLength, normalizeSearch, trimSpaces } from '../../core/normalize'
import { consumeRateLimit } from '../../core/rateLimit'
import { Roles, type RpcModule } from '../../rpc/registry'
import { containsLike } from '../access/text'
import { canViewRosterMember, createVisibilityIndex, hasActiveEnrollment } from '../access/visibility'

/**
 * Reports: students flag a user or class for review; administrators list and
 * resolve the reports.
 */

export const REPORT_REASONS = ['suspicious_user', 'inappropriate_name', 'incorrect_class_information', 'duplicate_class', 'other'] as const
export const REPORT_STATUSES = ['open', 'in_review', 'resolved', 'dismissed'] as const

// ------------------------------------------------------------ filing a report

/**
 * `private.create_report(...)`: files a report about one visible student or
 * one active class (or neither, for `other`). At most ten a day per account.
 */
export function createReport(ctx: Ctx, reason: string | null, explanation: string | null, targetUserId: string | null, targetClassId: string | null): string {
  const actorId = requireActiveUser(ctx)
  consumeRateLimit(ctx, actorId, 'report_create', 10, SECONDS.day)
  if (charLength(explanation ?? '') > 2000) raise(SqlState.tooLong, 'report_explanation_too_long')
  if (targetUserId !== null && targetClassId !== null) raise(SqlState.check, 'single_report_target_required')
  if (targetUserId === actorId) raise(SqlState.check, 'cannot_report_self')
  if (targetUserId !== null) {
    const onboarded = ctx.db.get('SELECT 1 FROM profiles WHERE id = ? AND onboarding_completed = 1', targetUserId) !== undefined
    if (!onboarded || !canViewRosterMember(ctx, actorId, targetUserId)) raise(SqlState.notFound, 'reported_user_not_found')
  }
  if (targetClassId !== null) {
    const activeClass = ctx.db.get(`SELECT 1 FROM classes WHERE id = ? AND status = 'active'`, targetClassId) !== undefined
    if (!activeClass || !(hasActiveEnrollment(ctx, actorId) || isAdmin(ctx, actorId))) raise(SqlState.notFound, 'reported_class_not_found')
  }
  const reportId = ctx.newId()
  ctx.db.run(
    `INSERT INTO reports (id, reporter_id, reported_user_id, reported_class_id, reason_category, explanation, status, created_at)
     VALUES (?, ?, ?, ?, ?, ?, 'open', ?)`,
    reportId, actorId, targetUserId, targetClassId, reason, blankToNull(explanation), ctx.now,
  )
  return reportId
}

// ------------------------------------------------------------ report target search

export interface ReportableUser {
  student_id: string
  full_name: string
  grade: number | null
}

/**
 * `private.search_reportable_users(name_query, target_user_id, result_limit)`:
 * onboarded, active students the caller may see in a roster, by name or id.
 */
export function searchReportableUsers(ctx: Ctx, nameQuery: string | null, targetUserId: string | null, resultLimit: number | null): ReportableUser[] {
  const actorId = requireActiveUser(ctx)
  const normalizedQuery = normalizeSearch(nameQuery)
  const limit = Math.min(Math.max(resultLimit ?? 1, 1), 50)
  // `normalized_name like '%' || normalized_query || '%'`: wildcards in the query stay wildcards, as in the original.
  const matches = targetUserId === null && normalizedQuery !== '' ? containsLike(normalizedQuery) : null
  const candidates = ctx.db.all<ReportableUser & { normalized_name: string }>(
    `SELECT profile.id AS student_id, profile.full_name, profile.grade, profile.normalized_name
     FROM profiles profile
     JOIN account_moderation moderation ON moderation.user_id = profile.id
     WHERE profile.id <> ?
       AND profile.onboarding_completed = 1
       AND moderation.suspended_at IS NULL
       AND moderation.deleted_at IS NULL
       AND (? IS NULL OR profile.id = ?)
     ORDER BY profile.full_name`,
    actorId, targetUserId, targetUserId,
  )
  const visibility = createVisibilityIndex(ctx, actorId)
  const results: ReportableUser[] = []
  for (const candidate of candidates) {
    if (results.length >= limit) break
    if (matches && !matches(candidate.normalized_name)) continue
    // `private.can_view_roster_member(actor_id, profile.id)`.
    if (visibility.reasonTo(candidate.student_id) === 'private') continue
    results.push({ student_id: candidate.student_id, full_name: candidate.full_name, grade: candidate.grade })
  }
  return results
}

// ------------------------------------------------------------ administration

export interface AdminReport {
  report_id: string
  reason_category: string
  explanation: string | null
  status: string
  reporter_id: string | null
  reporter_name: string | null
  reported_user_id: string | null
  reported_user_name: string | null
  reported_class_id: string | null
  reported_course_name: string | null
  assigned_admin_id: string | null
  assigned_admin_name: string | null
  resolution_notes: string | null
  created_at: string
  resolved_at: string | null
}

/** `private.admin_list_reports()`: the 200 newest reports with names resolved. */
export function adminListReports(ctx: Ctx): AdminReport[] {
  requireAdmin(ctx)
  return ctx.db.all<AdminReport>(
    `SELECT r.id AS report_id, r.reason_category, r.explanation, r.status,
            r.reporter_id, reporter.full_name AS reporter_name,
            r.reported_user_id, reported_user.full_name AS reported_user_name,
            r.reported_class_id, coalesce(cn.name, r.reported_course_name_snapshot) AS reported_course_name,
            r.assigned_admin_id, assigned_admin.full_name AS assigned_admin_name,
            r.resolution_notes, r.created_at, r.resolved_at
     FROM reports r
     LEFT JOIN profiles reporter ON reporter.id = r.reporter_id
     LEFT JOIN profiles reported_user ON reported_user.id = r.reported_user_id
     LEFT JOIN classes reported_class ON reported_class.id = r.reported_class_id
     LEFT JOIN course_names cn ON cn.id = reported_class.course_name_id
     LEFT JOIN profiles assigned_admin ON assigned_admin.id = r.assigned_admin_id
     ORDER BY r.created_at DESC
     LIMIT 200`,
  )
}

interface ReportRow {
  id: string
  reporter_id: string | null
  reported_user_id: string | null
  reported_class_id: string | null
  reason_category: string
  explanation: string | null
  status: string
  assigned_admin_id: string | null
  resolution_notes: string | null
  created_at: string
  resolved_at: string | null
  reported_course_name_snapshot: string | null
}

function getReport(ctx: Ctx, reportId: string | null): ReportRow | undefined {
  return ctx.db.get<ReportRow>('SELECT * FROM reports WHERE id = ?', reportId)
}

/** `private.admin_resolve_report(...)`: closes a report as resolved or dismissed, audited as `report_resolved`. */
export function adminResolveReport(ctx: Ctx, reportId: string | null, nextStatus: string | null, notes: string | null): void {
  const actorId = requireAdmin(ctx)
  // `next_status not in (...)` is NULL for a NULL status, so NULL passes here and fails the NOT NULL constraint below.
  if (nextStatus !== null && nextStatus !== 'resolved' && nextStatus !== 'dismissed') raise(SqlState.check, 'final_report_status_required')
  if (charLength(trimSpaces(notes ?? '')) < 3) raise(SqlState.check, 'resolution_notes_required')
  const before = getReport(ctx, reportId)
  if (!before) raise(SqlState.notFound, 'report_not_found')
  ctx.db.run(
    'UPDATE reports SET status = ?, assigned_admin_id = ?, resolution_notes = ?, resolved_at = ? WHERE id = ?',
    nextStatus, actorId, notes, ctx.now, before.id,
  )
  const after = getReport(ctx, before.id)
  writeAudit(ctx, {
    actorId, action: 'report_resolved', targetType: 'report', targetId: before.id, before, after: after ?? null, reason: notes,
  })
}

// ------------------------------------------------------------ registry

export const rpcs: RpcModule = {
  create_report: {
    roles: Roles.user,
    handler: (ctx, args) => createReport(
      ctx,
      args.enum('p_reason_category', 'report_reason', REPORT_REASONS),
      args.text('p_explanation', { default: null }),
      args.uuid('p_reported_user_id', { default: null }),
      args.uuid('p_reported_class_id', { default: null }),
    ),
  },
  search_reportable_users: {
    roles: Roles.user,
    handler: (ctx, args) => searchReportableUsers(
      ctx,
      args.text('p_query', { default: '' }),
      args.uuid('p_user_id', { default: null }),
      args.int('p_limit', { default: 20 }),
    ),
  },
  admin_list_reports: {
    roles: Roles.user,
    handler: (ctx) => adminListReports(ctx),
  },
  admin_resolve_report: {
    roles: Roles.user,
    handler: (ctx, args) => adminResolveReport(
      ctx,
      args.uuid('p_report_id'),
      args.enum('p_status', 'report_status', REPORT_STATUSES),
      args.text('p_resolution_notes'),
    ),
  },
}

export const internalRpcs: RpcModule = {}

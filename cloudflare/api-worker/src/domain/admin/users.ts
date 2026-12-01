import type { Ctx } from '../../core/context'
import { raise, SqlState } from '../../core/errors'
import { writeAudit, writeEventLog } from '../../core/eventLog'
import { isActiveUser, requireAdmin, requireSuperAdmin } from '../../core/guards'
import { charLength, normalizeSearch, trimSpaces } from '../../core/normalize'
import { bool } from '../../core/values'
import { normalizeEmail } from '../../auth/users'
import { revokeAllSessions } from '../../auth/store'
import { getModeration, updateModeration } from '../../tables/accountModeration'
import { deactivateActiveEnrollmentsForStudent } from '../../tables/classEnrollments'
import { getProfile, updateProfile, type PrivacySetting } from '../../tables/profiles'
import { compareText, containsLike } from '../access/text'
import { removeAccount } from './accountRemoval'
import { moderationJson, profileJson } from './snapshots'

/** Administrator tools for accounts and roles. */

type AccountStatus = 'active' | 'suspended' | 'deleted'

export interface AdminUserRecord {
  user_id: string
  full_name: string
  grade: number | null
  privacy_setting: PrivacySetting
  status: AccountStatus
  is_admin: boolean
  created_at: string
  last_login_at: string | null
  last_active_at: string | null
}

interface UserListRow {
  id: string
  full_name: string
  normalized_name: string
  grade: number | null
  privacy_setting: PrivacySetting
  created_at: string
  last_login_at: string | null
  last_active_at: string | null
  suspended_at: string | null
  deleted_at: string | null
  is_admin: number
}

function accountStatus(row: { suspended_at: string | null; deleted_at: string | null }): AccountStatus {
  if (row.deleted_at !== null) return 'deleted'
  if (row.suspended_at !== null) return 'suspended'
  return 'active'
}

/** `private.admin_list_users`: up to 500 accounts by name, filtered by name, grade and status. */
export function adminListUsers(ctx: Ctx, searchQuery: string | null, gradeFilter: number | null, statusFilter: string | null): AdminUserRecord[] {
  requireAdmin(ctx)
  // `search_query = ''` is NULL for a NULL query, which then matches `like '%' || normalize_search(NULL) || '%'`, i.e. everything.
  const matchesName = searchQuery === '' ? () => true : containsLike(normalizeSearch(searchQuery))
  const rows = ctx.db.all<UserListRow>(
    `SELECT p.id, p.full_name, p.normalized_name, p.grade, p.privacy_setting, p.created_at, p.last_login_at, p.last_active_at,
            m.suspended_at, m.deleted_at,
            EXISTS (SELECT 1 FROM user_roles r WHERE r.user_id = p.id AND r.role = 'administrator') AS is_admin
     FROM profiles p JOIN account_moderation m ON m.user_id = p.id`,
  )
  return rows
    .filter((row) => matchesName(row.normalized_name))
    .filter((row) => gradeFilter === null || row.grade === gradeFilter)
    .filter((row) => statusFilter === null || statusFilter === '' || statusFilter === accountStatus(row))
    .sort((left, right) => compareText(left.full_name, right.full_name))
    .slice(0, 500)
    .map((row) => ({
      user_id: row.id,
      full_name: row.full_name,
      grade: row.grade,
      privacy_setting: row.privacy_setting,
      status: accountStatus(row),
      is_admin: bool(row.is_admin) === true,
      created_at: row.created_at,
      last_login_at: row.last_login_at,
      last_active_at: row.last_active_at,
    }))
}

/** `private.admin_update_user`: sets name, grade and privacy, auditing the row before and after. */
export function adminUpdateUser(
  ctx: Ctx, targetUserId: string | null, nextFullName: string | null, nextGrade: number | null,
  nextPrivacy: PrivacySetting | null, actionReason: string | null,
): void {
  const actorId = requireAdmin(ctx)
  const before = targetUserId === null ? undefined : getProfile(ctx, targetUserId)
  if (!before || targetUserId === null) raise(SqlState.notFound, 'user_not_found')
  const after = updateProfile(ctx, targetUserId, { full_name: nextFullName, grade: nextGrade, privacy_setting: nextPrivacy }, { mode: 'definer' })
  writeAudit(ctx, {
    actorId, action: 'profile_changed', targetType: 'user', targetId: targetUserId,
    before: profileJson(before), after: after ? profileJson(after) : null, reason: actionReason,
  })
}

/** `private.admin_suspend_user`: suspends another account with a reason of at least three characters. */
export function adminSuspendUser(ctx: Ctx, targetUserId: string | null, actionReason: string | null): void {
  const actorId = requireAdmin(ctx)
  if (targetUserId === actorId) raise(SqlState.forbidden, 'administrators_cannot_suspend_themselves')
  if (charLength(trimSpaces(actionReason ?? '')) < 3) raise(SqlState.check, 'suspension_reason_required')
  const before = targetUserId === null ? undefined : getModeration(ctx, targetUserId)
  if (!before || targetUserId === null) raise(SqlState.notFound, 'user_not_found')
  updateModeration(ctx, targetUserId, { suspended_at: ctx.now, suspended_by: actorId, suspension_reason: trimSpaces(actionReason as string) })
  writeAudit(ctx, {
    actorId, action: 'user_suspended', targetType: 'user', targetId: targetUserId,
    before: moderationJson(before), after: { suspended: true }, reason: actionReason,
  })
}

/** `private.admin_restore_user`: lifts a suspension. */
export function adminRestoreUser(ctx: Ctx, targetUserId: string | null, actionReason: string | null): void {
  const actorId = requireAdmin(ctx)
  const before = targetUserId === null ? undefined : getModeration(ctx, targetUserId)
  if (!before || targetUserId === null) raise(SqlState.notFound, 'user_not_found')
  updateModeration(ctx, targetUserId, { suspended_at: null, suspended_by: null, suspension_reason: null })
  writeAudit(ctx, {
    actorId, action: 'user_restored', targetType: 'user', targetId: targetUserId,
    before: moderationJson(before), after: { suspended: false }, reason: actionReason,
  })
}

/** `private.admin_promote_user`: grants the administrator role to an active account. */
export function adminPromoteUser(ctx: Ctx, targetUserId: string | null, actionReason: string | null): void {
  const actorId = requireAdmin(ctx)
  if (!isActiveUser(ctx, targetUserId)) raise(SqlState.notFound, 'active_user_not_found')
  requireProvenEmail(ctx, targetUserId as string)
  ctx.db.run(
    `INSERT INTO user_roles (user_id, role, granted_by, granted_at) VALUES (?, 'administrator', ?, ?)
     ON CONFLICT (user_id) DO UPDATE SET role = excluded.role, granted_by = ?, granted_at = ?`,
    targetUserId, actorId, ctx.now, actorId, ctx.now,
  )
  writeAudit(ctx, {
    actorId, action: 'admin_promoted', targetType: 'role', targetId: targetUserId,
    before: null, after: { role: 'administrator' }, reason: actionReason,
  })
}

/**
 * Elevated access is only given to an account whose email address has been
 * proven (a Google sign-in or a completed password reset). Not in the
 * original, which relied on Supabase Auth: here anyone can register an
 * address they do not own, and an administrator choosing "the account with
 * this address" must not end up promoting whoever got there first.
 */
function requireProvenEmail(ctx: Ctx, userId: string): void {
  const proven = ctx.db.get('SELECT 1 FROM auth_users WHERE id = ? AND email_verified_at IS NOT NULL', userId) !== undefined
  if (!proven) raise(SqlState.invalidParameter, 'email_not_verified')
}

/** `private.admin_remove_user_role`: removes the administrator role, never from the last administrator acting on themselves. */
export function adminRemoveUserRole(ctx: Ctx, targetUserId: string | null, actionReason: string | null): void {
  const actorId = requireAdmin(ctx)
  const adminCount = ctx.db.value<number>(`SELECT count(*) FROM user_roles WHERE role = 'administrator'`) ?? 0
  if (targetUserId === actorId && adminCount <= 1) raise(SqlState.forbidden, 'last_administrator_cannot_remove_self')
  const removed = ctx.db.run(`DELETE FROM user_roles WHERE user_id = ? AND role = 'administrator'`, targetUserId).changes
  if (removed === 0) raise(SqlState.notFound, 'administrator_role_not_found')
  writeAudit(ctx, {
    actorId, action: 'admin_removed', targetType: 'role', targetId: targetUserId,
    before: { role: 'administrator' }, after: null, reason: actionReason,
  })
}

/**
 * `private.admin_delete_user`: marks the account deleted, deactivates its
 * enrollments, audits the action, ends its sessions and deletes it. The last
 * administrator cannot be deleted.
 */
export function adminDeleteUser(ctx: Ctx, targetUserId: string | null, actionReason: string | null): void {
  const actorId = requireAdmin(ctx)
  const profile = targetUserId === null ? undefined : getProfile(ctx, targetUserId)
  const moderation = targetUserId === null ? undefined : getModeration(ctx, targetUserId)
  if (!profile || !moderation || targetUserId === null) raise(SqlState.notFound, 'user_not_found')
  const targetIsAdmin = ctx.db.get(`SELECT 1 FROM user_roles WHERE user_id = ? AND role = 'administrator'`, targetUserId) !== undefined
  if (targetIsAdmin && (ctx.db.value<number>(`SELECT count(*) FROM user_roles WHERE role = 'administrator'`) ?? 0) <= 1) {
    raise(SqlState.forbidden, 'cannot_delete_last_administrator')
  }
  updateModeration(ctx, targetUserId, {
    deleted_at: ctx.now, suspended_at: ctx.now, suspended_by: actorId, suspension_reason: 'Account deleted by administrator',
  })
  deactivateActiveEnrollmentsForStudent(ctx, targetUserId)
  writeAudit(ctx, {
    actorId, action: 'user_deleted', targetType: 'user', targetId: targetUserId,
    before: { profile: profileJson(profile), moderation: moderationJson(moderation) }, after: { deleted: true }, reason: actionReason,
  })
  revokeAllSessions(ctx, targetUserId)
  removeAccount(ctx, targetUserId)
}

/** `private.admin_record_profile_picture_removed`: bumps the avatar cache key and records the removal. */
export function adminRecordProfilePictureRemoved(ctx: Ctx, targetUserId: string | null, actionReason: string | null): void {
  const actorId = requireAdmin(ctx)
  // `set updated_at = clock_timestamp()` was overwritten by `set_updated_at` with `now()`.
  const updated = targetUserId === null ? undefined : updateProfile(ctx, targetUserId, {}, { mode: 'definer' })
  if (!updated || targetUserId === null) raise(SqlState.notFound, 'user_not_found')
  writeAudit(ctx, {
    actorId, action: 'profile_picture_removed', targetType: 'user', targetId: targetUserId,
    before: { profile_picture: 'present_or_unknown' }, after: { profile_picture: 'removed' }, reason: actionReason,
  })
  writeEventLog(ctx, {
    category: 'audit', name: 'profile_picture_removed', actorId, subjectId: targetUserId, targetType: 'user', targetId: targetUserId,
    result: 'succeeded', metadata: { removed_by_administrator: true },
  })
}

/** `private.add_super_admin`: grants elevated access to the account with exactly this email. */
export function addSuperAdmin(ctx: Ctx, targetEmail: string | null): string {
  const actorId = requireSuperAdmin(ctx)
  const targetUserId = targetEmail === null
    ? undefined
    : ctx.db.value<string>('SELECT id FROM auth_users WHERE email_normalized = ?', normalizeEmail(targetEmail))
  if (targetUserId === undefined) raise(SqlState.notFound, 'user_not_found')
  requireProvenEmail(ctx, targetUserId)
  ctx.db.run(
    'INSERT INTO super_admins (user_id, granted_by, granted_at) VALUES (?, ?, ?) ON CONFLICT (user_id) DO NOTHING',
    targetUserId, actorId, ctx.now,
  )
  writeEventLog(ctx, {
    category: 'admin', name: 'elevated_access_granted', actorId, subjectId: targetUserId, targetType: 'user', targetId: targetUserId,
    result: 'succeeded', metadata: { grant_method: 'exact_email_lookup' },
  })
  return targetUserId
}

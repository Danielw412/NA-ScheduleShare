import type { Ctx } from './context'
import { raise, SqlState } from './errors'

/**
 * Who may do what. These are the ports of the `private.is_*` / `require_*`
 * functions every other function calls first. Authorization lives here and in
 * the handlers that call these; nothing else stands between a request and a
 * table (there is no row level security underneath).
 */

/**
 * The account that is always an elevated administrator, so a fresh database
 * can be administered. The address must have been proven (see
 * `auth_users.email_verified_at`): password sign-up does not verify email, so
 * the address alone grants nothing.
 */
export const BOOTSTRAP_SUPER_ADMIN_EMAIL = 'danielruoqiao@gmail.com'

/** `private.is_active_user`: has a profile and is neither suspended nor deleted. */
export function isActiveUser(ctx: Ctx, userId: string | null): boolean {
  if (userId === null) return false
  return ctx.db.get(
    `SELECT 1 FROM profiles p
     JOIN account_moderation m ON m.user_id = p.id
     WHERE p.id = ? AND m.suspended_at IS NULL AND m.deleted_at IS NULL`,
    userId,
  ) !== undefined
}

/** `private.is_admin`: an active user holding the administrator role. */
export function isAdmin(ctx: Ctx, userId: string | null): boolean {
  if (!isActiveUser(ctx, userId)) return false
  return ctx.db.get(
    `SELECT 1 FROM user_roles r JOIN auth_users u ON u.id = r.user_id
     WHERE r.user_id = ? AND r.role = 'administrator' AND u.email_verified_at IS NOT NULL`, userId,
  ) !== undefined
}

/** `private.is_super_admin`: an active user who is the bootstrap account or was granted elevated access. */
export function isSuperAdmin(ctx: Ctx, userId: string | null): boolean {
  if (!isActiveUser(ctx, userId)) return false
  return ctx.db.get(
    `SELECT 1 FROM auth_users u WHERE u.id = ? AND u.email_verified_at IS NOT NULL
       AND (u.email_normalized = ? OR EXISTS (SELECT 1 FROM super_admins s WHERE s.user_id = u.id))`,
    userId, BOOTSTRAP_SUPER_ADMIN_EMAIL,
  ) !== undefined
}

/** `private.require_active_user()`: returns the caller's id or raises `active_account_required`. */
export function requireActiveUser(ctx: Ctx): string {
  if (!isActiveUser(ctx, ctx.userId)) raise(SqlState.forbidden, 'active_account_required')
  return ctx.userId as string
}

/** `private.require_admin()`: returns the caller's id or raises `administrator_access_required`. */
export function requireAdmin(ctx: Ctx): string {
  if (!isAdmin(ctx, ctx.userId)) raise(SqlState.forbidden, 'administrator_access_required')
  return ctx.userId as string
}

/** `private.require_super_admin()`: returns the caller's id or raises `elevated_administrator_access_required`. */
export function requireSuperAdmin(ctx: Ctx, candidateUserId: string | null = ctx.userId): string {
  if (!isSuperAdmin(ctx, candidateUserId)) raise(SqlState.forbidden, 'elevated_administrator_access_required')
  return candidateUserId as string
}

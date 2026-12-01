import { addSeconds, SECONDS, type Ctx } from '../../core/context'
import { hmacSha256Hex, sha256Hex } from '../../core/crypto'
import { raise, SqlState } from '../../core/errors'
import { withoutClientPersonalData, writeEventLog } from '../../core/eventLog'
import { isActiveUser, isAdmin, isSuperAdmin } from '../../core/guards'
import { pgLower, trimSpaces } from '../../core/normalize'
import { bool } from '../../core/values'
import { Roles, type RpcModule } from '../../rpc/registry'
import { findAuthUserByEmail } from '../../auth/users'
import { getProfile, PRIVACY_SETTINGS, updateProfile, type ProfileRow } from '../../tables/profiles'

/**
 * Accounts: the signed-in user's own profile and account state, and the
 * account-level activity events.
 */

// ------------------------------------------------------------ account state

export interface AccountState {
  suspended: boolean
  suspension_reason: string | null
  deleted: boolean
}

/** `private.get_my_account_state()`: zero or one row for the caller. */
export function getMyAccountState(ctx: Ctx): AccountState[] {
  const row = ctx.db.get<{ suspended_at: string | null; suspension_reason: string | null; deleted_at: string | null }>(
    'SELECT suspended_at, suspension_reason, deleted_at FROM account_moderation WHERE user_id = ?',
    ctx.userId,
  )
  if (!row) return []
  return [{ suspended: row.suspended_at !== null, suspension_reason: row.suspension_reason, deleted: row.deleted_at !== null }]
}

/** `private.mark_user_active()`: refreshes `last_active_at` at most every ten minutes. */
export function markUserActive(ctx: Ctx): void {
  const actorId = ctx.userId
  if (actorId === null) return
  const profile = getProfile(ctx, actorId)
  if (!profile) return
  if (profile.last_active_at !== null && profile.last_active_at >= addSeconds(ctx.now, -10 * SECONDS.minute)) return
  updateProfile(ctx, actorId, { last_active_at: ctx.now }, { mode: 'definer' })
}

// ------------------------------------------------------------ own profile

/** The profile columns the signed-in user could select from their own row. */
export interface OwnProfile {
  id: string
  full_name: string
  grade: number | null
  privacy_setting: string
  onboarding_completed: boolean
  students_visited_at: string | null
  created_at: string
  updated_at: string
}

function ownProfile(row: ProfileRow): OwnProfile {
  return {
    id: row.id,
    full_name: row.full_name,
    grade: row.grade,
    privacy_setting: row.privacy_setting,
    onboarding_completed: bool(row.onboarding_completed) === true,
    students_visited_at: row.students_visited_at,
    created_at: row.created_at,
    updated_at: row.updated_at,
  }
}

/**
 * The caller's own profile, or null. Replaces the direct `profiles` read: the
 * row was visible only to an active account (`profiles_select_permitted`).
 */
export function getMyProfile(ctx: Ctx): OwnProfile | null {
  if (!isActiveUser(ctx, ctx.userId)) return null
  const row = getProfile(ctx, ctx.userId as string)
  return row ? ownProfile(row) : null
}

/**
 * Applies a self-service edit. Replaces the direct `profiles` update, which
 * row level security restricted to the caller's own row while the account is
 * active (`profiles_update_self`) and column grants restricted to name, grade,
 * privacy, onboarding flag, and the students-tab marker. An inactive caller
 * changes nothing and gets no error, as an RLS-filtered update did.
 */
function updateOwnProfile(ctx: Ctx, patch: Parameters<typeof updateProfile>[2]): void {
  if (!isActiveUser(ctx, ctx.userId)) return
  updateProfile(ctx, ctx.userId as string, patch, { mode: 'direct' })
}

// ------------------------------------------------------------ account events

const AUTH_ATTEMPT_EVENTS = ['login_failed', 'login_blocked_rate_limit', 'password_reset_requested', 'password_reset_failed']

/**
 * `private.record_auth_attempt`: logs a failed or anonymous authentication
 * step against a hash of the email (never the address), at most once a minute
 * per event and address.
 */
export function recordAuthAttempt(ctx: Ctx, eventName: string | null, attemptedEmail: string | null, eventResult: string | null, errorCategory: string | null): void {
  // `if event_name not in (...)` is not true for NULL, so a NULL name reaches the insert and fails NOT NULL there.
  if (eventName !== null && !AUTH_ATTEMPT_EVENTS.includes(eventName)) raise(SqlState.invalidParameter, 'unsupported_auth_event')
  if (eventName === null) raise(SqlState.notNull, 'null value in column "event_type" of relation "event_logs" violates not-null constraint')
  // Keyed when the server has a key, so the log cannot be matched against a list of school addresses.
  const normalizedEmail = pgLower(trimSpaces(attemptedEmail ?? ''))
  const emailHash = ctx.hashKey ? hmacSha256Hex(ctx.hashKey, `auth-attempt:${normalizedEmail}`) : sha256Hex(normalizedEmail)
  const target = attemptedEmail === null ? undefined : findAuthUserByEmail(ctx, attemptedEmail)
  const recent = ctx.db.get(
    `SELECT 1 FROM event_logs WHERE event_type = ? AND metadata ->> 'email_hash' = ? AND created_at > ?`,
    eventName, emailHash, addSeconds(ctx.now, -SECONDS.minute),
  )
  if (recent) return
  writeEventLog(ctx, {
    category: 'security', name: eventName, actorId: null, subjectId: target?.id ?? null, targetType: 'authentication',
    targetId: null, result: eventResult === '' ? null : eventResult,
    metadata: { email_hash: emailHash, error_category: errorCategory === '' ? null : errorCategory },
  })
}

const AUTHENTICATED_EVENTS = [
  'login_succeeded', 'login_blocked_suspended', 'logout_all_devices', 'password_reset_completed', 'password_reset_failed',
  'profile_picture_changed', 'profile_picture_removed', 'profile_picture_rejected',
  'schedule_cleared', 'schedule_replaced', 'authorization_denied', 'admin_action_denied',
]

/** `private.record_authenticated_event`: logs an event about the caller's own account. */
export function recordAuthenticatedEvent(ctx: Ctx, eventName: string | null, eventResult: string | null, eventMetadata: unknown): void {
  const actorId = ctx.userId
  if (actorId === null) raise(SqlState.forbidden, 'authentication_required')
  if (eventName !== null && !AUTHENTICATED_EVENTS.includes(eventName)) raise(SqlState.invalidParameter, 'unsupported_authenticated_event')
  if (eventName === null) raise(SqlState.notNull, 'null value in column "event_type" of relation "event_logs" violates not-null constraint')
  writeEventLog(ctx, {
    category: eventName.startsWith('profile_') || eventName.startsWith('schedule_') ? 'audit' : 'security',
    name: eventName, actorId, subjectId: actorId, targetType: 'user', targetId: actorId,
    result: eventResult === '' ? null : eventResult, metadata: eventMetadata,
  })
  if (eventName === 'login_succeeded') {
    updateProfile(ctx, actorId, { last_login_at: ctx.now, last_active_at: ctx.now }, { mode: 'definer' })
  } else if (eventName === 'profile_picture_changed' || eventName === 'profile_picture_removed') {
    // Bumps `updated_at`, which the avatar URL uses as its cache key.
    updateProfile(ctx, actorId, {}, { mode: 'definer' })
  }
}

/**
 * Events only the server writes. In the original the browser reported them,
 * because sign-in happened in the browser against Supabase Auth. Sign-in now
 * happens here (`src/auth/store.ts`), which records these itself, so a
 * client may no longer claim them.
 */
const SERVER_RECORDED_EVENTS = ['login_succeeded', 'login_blocked_suspended', 'logout_all_devices', 'password_reset_completed', 'password_reset_failed']

/** `public.record_authenticated_event` as browsers may call it: every event except the server-recorded ones. */
export function recordClientEvent(ctx: Ctx, eventName: string | null, eventResult: string | null, eventMetadata: unknown): void {
  if (eventName !== null && SERVER_RECORDED_EVENTS.includes(eventName)) raise(SqlState.invalidParameter, 'unsupported_authenticated_event')
  recordAuthenticatedEvent(ctx, eventName, eventResult, withoutClientPersonalData(eventMetadata))
}

const ACCOUNT_EVENTS = ['account_deletion_requested', 'account_deleted', 'account_deletion_failed']

/** `private.service_record_account_event`: account lifecycle events written by the server. */
export function recordAccountEvent(ctx: Ctx, targetUserId: string | null, eventName: string | null, eventResult: string | null, eventMetadata: unknown): void {
  if (eventName !== null && !ACCOUNT_EVENTS.includes(eventName)) raise(SqlState.invalidParameter, 'unsupported_account_event')
  if (eventName === null) raise(SqlState.notNull, 'null value in column "event_type" of relation "event_logs" violates not-null constraint')
  writeEventLog(ctx, {
    category: 'security', name: eventName, actorId: targetUserId, subjectId: targetUserId, targetType: 'user',
    targetId: targetUserId, result: eventResult, metadata: eventMetadata,
  })
}

// ------------------------------------------------------------ registry

export const rpcs: RpcModule = {
  get_my_account_state: {
    roles: Roles.user,
    handler: (ctx) => getMyAccountState(ctx),
  },
  is_current_user_admin: {
    roles: Roles.user,
    handler: (ctx) => isAdmin(ctx, ctx.userId),
  },
  is_current_user_super_admin: {
    roles: Roles.user,
    handler: (ctx) => isSuperAdmin(ctx, ctx.userId),
  },
  mark_user_active: {
    roles: Roles.user,
    handler: (ctx) => markUserActive(ctx),
  },
  record_authenticated_event: {
    roles: Roles.user,
    handler: (ctx, args) => recordClientEvent(
      ctx,
      args.text('p_event_type'),
      args.text('p_result', { default: null }),
      args.json('p_metadata', { default: {} }),
    ),
  },

  // The four functions below replace direct `profiles` table access.
  get_my_profile: {
    roles: Roles.user,
    handler: (ctx) => getMyProfile(ctx),
  },
  complete_onboarding: {
    roles: Roles.user,
    handler: (ctx, args) => {
      const fullName = args.text('p_full_name')
      const grade = args.int('p_grade')
      const privacy = args.enum('p_privacy_setting', 'privacy_setting', PRIVACY_SETTINGS)
      updateOwnProfile(ctx, { full_name: fullName, grade, privacy_setting: privacy, onboarding_completed: true })
    },
  },
  update_my_profile: {
    roles: Roles.user,
    handler: (ctx, args) => {
      const fullName = args.text('p_full_name')
      const privacy = args.enum('p_privacy_setting', 'privacy_setting', PRIVACY_SETTINGS)
      updateOwnProfile(ctx, { full_name: fullName, privacy_setting: privacy })
    },
  },
  mark_students_visited: {
    roles: Roles.user,
    handler: (ctx) => {
      if (!isActiveUser(ctx, ctx.userId)) return
      const profile = getProfile(ctx, ctx.userId as string)
      if (!profile || profile.students_visited_at !== null) return
      updateOwnProfile(ctx, { students_visited_at: ctx.now })
    },
  },
}

export const internalRpcs: RpcModule = {
  // Authentication outcomes are recorded by the Worker's own sign-in code, not reported by browsers.
  record_auth_attempt: {
    roles: Roles.service,
    handler: (ctx, args) => recordAuthAttempt(
      ctx,
      args.text('p_event_type'),
      args.text('p_email'),
      args.text('p_result', { default: null }),
      args.text('p_error_category', { default: null }),
    ),
  },
  service_record_account_event: {
    roles: Roles.service,
    handler: (ctx, args) => recordAccountEvent(
      ctx,
      args.uuid('p_user_id'),
      args.text('p_event_type'),
      args.text('p_result', { default: null }),
      args.json('p_metadata', { default: {} }),
    ),
  },
}

import { addSeconds, SECONDS, type Ctx } from '../core/context'
import { constantTimeEqual, hmacSha256Hex, sha256Hex, toBase64Url } from '../core/crypto'
import { recordAuthAttempt, recordAuthenticatedEvent } from '../domain/accounts'
import { decoySalt, type PasswordCredential } from './password'
import { createAuthUser, findAuthUserByEmail, getAuthUser, isSupportedEmail, normalizeEmail, type AuthUserRow } from './users'

/**
 * Authentication state: sessions, single-use tokens, rate limits, and the
 * sign-in flows. Everything here is synchronous and runs inside the Durable
 * Object's transaction. All network calls (Google, email) happen in the
 * stateless Worker, which calls these functions before and after. Passwords
 * never reach the server: the browser derives a key from the password and
 * this code compares its SHA-256 (see `password.ts`).
 *
 * Secrets are never stored: session tokens, recovery tokens, OAuth state and
 * exchange codes are kept only as SHA-256 hashes.
 */

export const AUTH_POLICY = {
  /** A session ends after this long without use ... */
  sessionIdleSeconds: 30 * SECONDS.day,
  /** ... and no later than this after sign-in, however often it is used. */
  sessionAbsoluteSeconds: 180 * SECONDS.day,
  /** `last_used_at` is refreshed at most this often, to avoid a write per request. */
  sessionTouchSeconds: 5 * SECONDS.minute,
  /** A session opened by a reset link can only set a password, and ends this soon whether or not it is used. */
  recoverySessionSeconds: 30 * SECONDS.minute,
  recoveryTokenSeconds: SECONDS.hour,
  oauthStateSeconds: 10 * SECONDS.minute,
  oauthExchangeSeconds: 2 * SECONDS.minute,
  limits: {
    passwordParamsPerIp: { max: 60, windowSeconds: 5 * SECONDS.minute },
    // Per address, as the previous auth system had it (a school shares few addresses).
    signInPerIp: { max: 20, windowSeconds: 5 * SECONDS.minute },
    // One client guessing at one account is stopped early ...
    signInPerEmailAndIp: { max: 10, windowSeconds: 5 * SECONDS.minute },
    // ... while the account-wide cap is high, so outsiders cannot cheaply lock a student out.
    signInPerEmail: { max: 50, windowSeconds: 5 * SECONDS.minute },
    signUpPerIp: { max: 20, windowSeconds: 5 * SECONDS.minute },
    recoveryPerIp: { max: 10, windowSeconds: SECONDS.hour },
    recoveryPerEmailBurst: { max: 1, windowSeconds: SECONDS.minute },
    recoveryPerEmail: { max: 4, windowSeconds: SECONDS.hour },
    tokenPerIp: { max: 30, windowSeconds: 5 * SECONDS.minute },
    // A school can share one address. A full homeroom or grade signs in together.
    googlePerIp: { max: 600, windowSeconds: 5 * SECONDS.minute },
  },
} as const

export type SessionMethod = 'password' | 'google' | 'recovery'

/** Hook for revoking what a previous, unproven holder of the account shared. Set by the sharing/access wiring. */
export type ReclaimHook = (ctx: Ctx, userId: string) => void

export interface IssuedSession {
  /** The bearer token. Returned to the client once and never stored. */
  token: string
  user: { id: string; email: string }
  /** When the session ends if it is not used again. */
  expires_at: string
  /** True while the session may only set a new password. */
  recovery: boolean
}

export interface SessionInfo {
  sessionId: string
  userId: string
  email: string
  recoveryOnly: boolean
}

function newSecret(ctx: Ctx, prefix: string): string {
  return `${prefix}${toBase64Url(ctx.randomBytes(32))}`
}

// ---------------------------------------------------------------- sessions

export function issueSession(ctx: Ctx, user: AuthUserRow, method: SessionMethod, options: { recoveryOnly?: boolean } = {}): IssuedSession {
  const token = newSecret(ctx, 'ss_')
  const recoveryEnd = addSeconds(ctx.now, AUTH_POLICY.recoverySessionSeconds)
  const idleExpiresAt = options.recoveryOnly ? recoveryEnd : addSeconds(ctx.now, AUTH_POLICY.sessionIdleSeconds)
  const absoluteExpiresAt = options.recoveryOnly ? recoveryEnd : addSeconds(ctx.now, AUTH_POLICY.sessionAbsoluteSeconds)
  ctx.db.run(
    `INSERT INTO auth_sessions (id, user_id, token_hash, method, recovery_only, created_at, last_used_at, idle_expires_at, absolute_expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ctx.newId(), user.id, sha256Hex(token), method, options.recoveryOnly ? 1 : 0, ctx.now, ctx.now,
    idleExpiresAt, absoluteExpiresAt,
  )
  return { token, user: { id: user.id, email: user.email }, expires_at: idleExpiresAt, recovery: options.recoveryOnly === true }
}

/** Resolves a bearer token to its session, extending the idle expiry. Returns null for unknown, expired, or malformed tokens. */
export function findSession(ctx: Ctx, token: string | null): SessionInfo | null {
  if (!token || token.length > 200 || !token.startsWith('ss_')) return null
  const row = ctx.db.get<{ id: string; user_id: string; email: string; recovery_only: number; last_used_at: string; idle_expires_at: string; absolute_expires_at: string }>(
    `SELECT s.id, s.user_id, u.email, s.recovery_only, s.last_used_at, s.idle_expires_at, s.absolute_expires_at
     FROM auth_sessions s JOIN auth_users u ON u.id = s.user_id
     WHERE s.token_hash = ?`,
    sha256Hex(token),
  )
  if (!row) return null
  if (row.idle_expires_at <= ctx.now || row.absolute_expires_at <= ctx.now) {
    ctx.db.run('DELETE FROM auth_sessions WHERE id = ?', row.id)
    return null
  }
  if (row.last_used_at < addSeconds(ctx.now, -AUTH_POLICY.sessionTouchSeconds)) {
    const idle = addSeconds(ctx.now, AUTH_POLICY.sessionIdleSeconds)
    ctx.db.run(
      'UPDATE auth_sessions SET last_used_at = ?, idle_expires_at = ? WHERE id = ?',
      ctx.now, idle < row.absolute_expires_at ? idle : row.absolute_expires_at, row.id,
    )
  }
  return { sessionId: row.id, userId: row.user_id, email: row.email, recoveryOnly: row.recovery_only === 1 }
}

export function revokeAllSessions(ctx: Ctx, userId: string, exceptSessionId?: string): void {
  if (exceptSessionId) ctx.db.run('DELETE FROM auth_sessions WHERE user_id = ? AND id <> ?', userId, exceptSessionId)
  else ctx.db.run('DELETE FROM auth_sessions WHERE user_id = ?', userId)
}

/** Removes every way to authenticate as the account except what the caller re-establishes: sessions and pending single-use tokens. */
export function revokeCredentials(ctx: Ctx, userId: string, exceptSessionId?: string): void {
  revokeAllSessions(ctx, userId, exceptSessionId)
  ctx.db.run('DELETE FROM auth_tokens WHERE user_id = ?', userId)
}

/** Housekeeping, called from the daily cron. */
export function pruneAuthState(ctx: Ctx): void {
  ctx.db.run('DELETE FROM auth_sessions WHERE idle_expires_at <= ? OR absolute_expires_at <= ?', ctx.now, ctx.now)
  ctx.db.run('DELETE FROM auth_tokens WHERE expires_at <= ?', addSeconds(ctx.now, -SECONDS.day))
  ctx.db.run('DELETE FROM auth_rate_limits WHERE window_start <= ?', addSeconds(ctx.now, -2 * SECONDS.day))
}

// ---------------------------------------------------------------- rate limits

export interface RateLimit {
  max: number
  windowSeconds: number
}

/**
 * Counts one attempt in a fixed window and reports whether it is within the
 * limit. The subject (IP address or email) is stored only as a keyed hash.
 * Once a window is full nothing more is written for it, so a client that is
 * already blocked cannot make the database do work.
 */
export function consumeAuthRateLimit(ctx: Ctx, hashKey: string, bucket: string, subject: string, limit: RateLimit): boolean {
  const windowStartMs = Math.floor(Date.parse(ctx.now) / (limit.windowSeconds * 1000)) * limit.windowSeconds * 1000
  const windowStart = new Date(windowStartMs).toISOString()
  const subjectHash = hmacSha256Hex(hashKey, `${bucket}:${subject}`)
  const used = ctx.db.value<number>(
    'SELECT attempts FROM auth_rate_limits WHERE bucket = ? AND subject_hash = ? AND window_start = ?',
    bucket, subjectHash, windowStart,
  ) ?? 0
  if (used >= limit.max) return false
  ctx.db.run(
    `INSERT INTO auth_rate_limits (bucket, subject_hash, window_start, attempts) VALUES (?, ?, ?, 1)
     ON CONFLICT (bucket, subject_hash, window_start) DO UPDATE SET attempts = attempts + 1`,
    bucket, subjectHash, windowStart,
  )
  return true
}

// ---------------------------------------------------------------- single-use tokens

type TokenKind = 'recovery' | 'oauth_state' | 'oauth_exchange'

function createToken(ctx: Ctx, kind: TokenKind, userId: string | null, payload: Record<string, unknown>, lifetimeSeconds: number): string {
  const secret = newSecret(ctx, '')
  ctx.db.run(
    'INSERT INTO auth_tokens (token_hash, kind, user_id, payload, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)',
    sha256Hex(secret), kind, userId, JSON.stringify(payload), ctx.now, addSeconds(ctx.now, lifetimeSeconds),
  )
  return secret
}

/**
 * Marks a token used and returns it, or null when it is unknown, expired,
 * already used, or of another kind. With `binding`, the token is only
 * consumed when that payload field has the presented value: a request that
 * holds the token but not its binding (another browser, a wrong verifier)
 * gets nothing and does not use the token up for the legitimate holder.
 */
function consumeToken(
  ctx: Ctx, kind: TokenKind, secret: string | null, binding?: { field: 'browserBinding' | 'clientChallenge'; value: string },
): { userId: string | null; payload: Record<string, unknown> } | null {
  if (!secret || secret.length > 200) return null
  const row = binding
    ? ctx.db.get<{ user_id: string | null; payload: string }>(
        `UPDATE auth_tokens SET consumed_at = ?
         WHERE token_hash = ? AND kind = ? AND consumed_at IS NULL AND expires_at > ? AND json_extract(payload, ?) = ?
         RETURNING user_id, payload`,
        ctx.now, sha256Hex(secret), kind, ctx.now, `$.${binding.field}`, binding.value,
      )
    : ctx.db.get<{ user_id: string | null; payload: string }>(
        `UPDATE auth_tokens SET consumed_at = ?
         WHERE token_hash = ? AND kind = ? AND consumed_at IS NULL AND expires_at > ?
         RETURNING user_id, payload`,
        ctx.now, sha256Hex(secret), kind, ctx.now,
      )
  return row ? { userId: row.user_id, payload: JSON.parse(row.payload) as Record<string, unknown> } : null
}

// ---------------------------------------------------------------- sign-in events

function recordSignIn(ctx: Ctx, user: AuthUserRow, provider: 'password' | 'google'): void {
  ctx.db.run('UPDATE auth_users SET last_sign_in_at = ?, updated_at = ? WHERE id = ?', ctx.now, ctx.now, user.id)
  const suspended = ctx.db.get('SELECT 1 FROM account_moderation WHERE user_id = ? AND suspended_at IS NOT NULL', user.id) !== undefined
  recordAuthenticatedEvent(
    ctx.as({ role: 'authenticated', userId: user.id }),
    suspended ? 'login_blocked_suspended' : 'login_succeeded',
    suspended ? 'blocked' : 'succeeded',
    { provider },
  )
}

// ---------------------------------------------------------------- password sign-up

export type SignUpResult =
  | { ok: true; session: IssuedSession }
  | { ok: false; reason: 'user_already_exists' | 'rate_limited' }

export function signUpWithPassword(ctx: Ctx, hashKey: string, input: { email: string; ip: string; password: PasswordCredential }): SignUpResult {
  if (!consumeAuthRateLimit(ctx, hashKey, 'sign_up_ip', input.ip, AUTH_POLICY.limits.signUpPerIp)) return { ok: false, reason: 'rate_limited' }
  if (findAuthUserByEmail(ctx, input.email)) return { ok: false, reason: 'user_already_exists' }
  const user = createAuthUser(ctx, { email: input.email, password: input.password, emailVerified: false })
  ctx.db.run('UPDATE auth_users SET last_sign_in_at = ? WHERE id = ?', ctx.now, user.id)
  return { ok: true, session: issueSession(ctx, user, 'password') }
}

// ---------------------------------------------------------------- password sign-in

export type PasswordParams = { limited: true } | { limited: false; salt: string }

/**
 * Step 1 of password sign-in: the salt the browser derives its key with. An
 * address without a password here gets a stable decoy, so the answer does not
 * reveal whether an account exists.
 */
export function passwordParams(ctx: Ctx, hashKey: string, input: { email: string; ip: string }): PasswordParams {
  if (!consumeAuthRateLimit(ctx, hashKey, 'password_params_ip', input.ip, AUTH_POLICY.limits.passwordParamsPerIp)) return { limited: true }
  // Both answers are always computed, so a real salt and a decoy cost the same work.
  const decoy = decoySalt(hashKey, normalizeEmail(input.email))
  const stored = findAuthUserByEmail(ctx, input.email)?.password_salt ?? null
  return { limited: false, salt: stored ?? decoy }
}

export type SignInResult =
  | { ok: true; session: IssuedSession }
  | { ok: false; reason: 'invalid_credentials' | 'rate_limited' }

/** A verifier no key hashes to; compared against when the account has no password so both cases do the same work. */
const NO_VERIFIER = '0'.repeat(64)

/**
 * Step 2: `verifier` is the SHA-256 of the key the browser derived from the
 * password. The comparison and the session are one transaction, so a password
 * reset that happened a moment ago wins.
 */
export function signInWithPassword(ctx: Ctx, hashKey: string, input: { email: string; ip: string; verifier: string }): SignInResult {
  const email = normalizeEmail(input.email)
  // An address that is over its own limit is turned away before anything else is counted or logged.
  if (!consumeAuthRateLimit(ctx, hashKey, 'sign_in_ip', input.ip, AUTH_POLICY.limits.signInPerIp)) return { ok: false, reason: 'rate_limited' }
  const withinPair = consumeAuthRateLimit(ctx, hashKey, 'sign_in_email_ip', `${email}|${input.ip}`, AUTH_POLICY.limits.signInPerEmailAndIp)
  const withinEmail = withinPair && consumeAuthRateLimit(ctx, hashKey, 'sign_in_email', email, AUTH_POLICY.limits.signInPerEmail)
  if (!withinPair || !withinEmail) {
    recordAuthAttempt(ctx, 'login_blocked_rate_limit', input.email, 'failed', 'rate_limit')
    return { ok: false, reason: 'rate_limited' }
  }
  const user = findAuthUserByEmail(ctx, input.email)
  const matches = constantTimeEqual(user?.password_verifier ?? NO_VERIFIER, input.verifier)
  if (!user || user.password_verifier === null || !matches) {
    recordAuthAttempt(ctx, 'login_failed', input.email, 'failed', 'invalid_credentials')
    return { ok: false, reason: 'invalid_credentials' }
  }
  recordSignIn(ctx, user, 'password')
  return { ok: true, session: issueSession(ctx, user, 'password') }
}

// ---------------------------------------------------------------- sign-out

/**
 * Signs the account out everywhere, as the original client did
 * (`scope: 'global'`). A reset-link session is not proof of being the
 * account holder until a password is set, so it can only end itself.
 */
export function signOutEverywhere(ctx: Ctx, session: SessionInfo): void {
  if (session.recoveryOnly) {
    ctx.db.run('DELETE FROM auth_sessions WHERE id = ?', session.sessionId)
    return
  }
  recordAuthenticatedEvent(ctx.as({ role: 'authenticated', userId: session.userId }), 'logout_all_devices', 'succeeded', {})
  revokeAllSessions(ctx, session.userId)
}

// ---------------------------------------------------------------- password recovery

export interface RecoveryRequest {
  /** The token to email, or null when nothing should be sent (unknown address or rate limited). The HTTP response is the same either way. */
  token: string | null
  email: string | null
}

export function requestPasswordRecovery(ctx: Ctx, hashKey: string, input: { email: string; ip: string }): RecoveryRequest {
  const email = normalizeEmail(input.email)
  // An address over its own limit is turned away before anything else is counted or logged.
  if (!consumeAuthRateLimit(ctx, hashKey, 'recovery_ip', input.ip, AUTH_POLICY.limits.recoveryPerIp)) return { token: null, email: null }
  const within = consumeAuthRateLimit(ctx, hashKey, 'recovery_email_burst', email, AUTH_POLICY.limits.recoveryPerEmailBurst)
    && consumeAuthRateLimit(ctx, hashKey, 'recovery_email', email, AUTH_POLICY.limits.recoveryPerEmail)
  if (!within) {
    recordAuthAttempt(ctx, 'password_reset_failed', input.email, 'failed', 'rate_limit')
    return { token: null, email: null }
  }
  recordAuthAttempt(ctx, 'password_reset_requested', input.email, 'requested', null)
  const user = findAuthUserByEmail(ctx, input.email)
  if (!user) return { token: null, email: null }
  // Earlier links stay valid until they expire or one is used: anyone can request a reset for an
  // address, and that must not cancel the link already sitting in the owner's inbox.
  return { token: createToken(ctx, 'recovery', user.id, {}, AUTH_POLICY.recoveryTokenSeconds), email: user.email }
}

/**
 * Hands an account whose email was never proven to the person who has now
 * proven it. Whoever created it may not be the mailbox owner, so every way
 * they could get back in or still see anything is removed in the same
 * transaction that marks the email proven: the password, sessions and pending
 * tokens, every linked Google account, and (through `onReclaim`) the share
 * link and schedule access the account gave or received.
 */
function reclaimAccount(ctx: Ctx, userId: string, onReclaim?: ReclaimHook): void {
  ctx.db.run('UPDATE auth_users SET password_salt = NULL, password_verifier = NULL, email_verified_at = ?, updated_at = ? WHERE id = ?', ctx.now, ctx.now, userId)
  revokeCredentials(ctx, userId)
  ctx.db.run('DELETE FROM auth_identities WHERE user_id = ?', userId)
  onReclaim?.(ctx, userId)
}

/**
 * Exchanges a recovery link for a session that can only set a new password.
 * Using the link proves the mailbox.
 *
 * Invariant relied on by `isSuperAdmin`: `email_verified_at` is only ever set
 * together with the revocation of every credential that existed before the
 * proof (here and in `completeGoogleSignIn`), or at account creation by a
 * provider that is authoritative for the mailbox.
 */
export function redeemRecoveryToken(ctx: Ctx, token: string | null, onReclaim?: ReclaimHook): IssuedSession | null {
  const consumed = consumeToken(ctx, 'recovery', token)
  if (!consumed || !consumed.userId) return null
  const user = getAuthUser(ctx, consumed.userId)
  if (!user) return null
  if (user.email_verified_at === null) reclaimAccount(ctx, user.id, onReclaim)
  return issueSession(ctx, user, 'recovery', { recoveryOnly: true })
}

export type SetPasswordResult = { ok: true; session: IssuedSession } | { ok: false; reason: 'session_invalid' | 'recovery_session_required' }

/**
 * Sets a new password from a recovery session. Every other session and
 * pending token is revoked, and the caller receives a fresh full session.
 */
export function setRecoveredPassword(ctx: Ctx, session: SessionInfo | null, password: PasswordCredential): SetPasswordResult {
  if (!session) return { ok: false, reason: 'session_invalid' }
  if (!session.recoveryOnly) return { ok: false, reason: 'recovery_session_required' }
  const user = getAuthUser(ctx, session.userId) as AuthUserRow
  ctx.db.run(
    'UPDATE auth_users SET password_salt = ?, password_verifier = ?, updated_at = ? WHERE id = ?',
    password.salt, password.verifier, ctx.now, user.id,
  )
  revokeCredentials(ctx, user.id)
  recordAuthenticatedEvent(ctx.as({ role: 'authenticated', userId: user.id }), 'password_reset_completed', 'succeeded', {})
  return { ok: true, session: issueSession(ctx, user, 'password') }
}

// ---------------------------------------------------------------- Google sign-in

export interface OAuthStatePayload {
  /** Where to send the browser afterwards; validated against the allowlist before it is stored. */
  redirectTo: string
  /** PKCE verifier for the code exchange with Google. */
  googleVerifier: string
  nonce: string
  /** S256 challenge supplied by the SPA; the final exchange must present the verifier. */
  clientChallenge: string
  /** Hash of the cookie that ties the flow to the browser that started it. */
  browserBinding: string
}

export function createOAuthState(ctx: Ctx, payload: OAuthStatePayload): string {
  return createToken(ctx, 'oauth_state', null, { ...payload }, AUTH_POLICY.oauthStateSeconds)
}

/** Uses up a sign-in state, but only for the browser that started it (`browserBinding` is the hash of its cookie). */
export function consumeOAuthState(ctx: Ctx, state: string | null, browserBinding: string): OAuthStatePayload | null {
  const consumed = consumeToken(ctx, 'oauth_state', state, { field: 'browserBinding', value: browserBinding })
  return consumed ? (consumed.payload as unknown as OAuthStatePayload) : null
}

export interface GoogleProfile {
  /** The stable Google account id (`sub`). */
  subject: string
  email: string
  /** Google's `email_verified` claim. */
  emailVerified: boolean
  /** True when Google is the mailbox provider (gmail.com or a Workspace domain), so its claim proves ownership. */
  authoritative: boolean
  name: string | null
}

export type GoogleSignInResult =
  | { ok: true; exchangeCode: string }
  | { ok: false; reason: 'google_email_unverified' | 'account_exists' | 'unsupported_email' }

/**
 * Finds or creates the account for a Google sign-in and issues the code the
 * SPA exchanges for a session.
 *
 * Accounts are matched by Google's stable subject id. An existing account
 * with the same email is linked only when Google is authoritative for that
 * mailbox. If that account's email was never proven (password sign-up does
 * not verify email), it may have been created by someone else and is
 * reclaimed first (`reclaimAccount`). If the account is proven and already
 * belongs to a different Google account, the address has changed hands at
 * Google; that is refused rather than giving the new holder the previous
 * student's data, and needs an administrator.
 */
export function completeGoogleSignIn(ctx: Ctx, profile: GoogleProfile, clientChallenge: string, onReclaim?: ReclaimHook): GoogleSignInResult {
  const identity = ctx.db.get<{ id: string; user_id: string }>(
    `SELECT id, user_id FROM auth_identities WHERE provider = 'google' AND provider_subject = ?`,
    profile.subject,
  )
  let user: AuthUserRow | undefined
  if (identity) {
    user = getAuthUser(ctx, identity.user_id)
    ctx.db.run('UPDATE auth_identities SET email = ?, last_sign_in_at = ? WHERE id = ?', profile.email, ctx.now, identity.id)
  } else {
    if (!profile.emailVerified) return { ok: false, reason: 'google_email_unverified' }
    if (!isSupportedEmail(profile.email)) return { ok: false, reason: 'unsupported_email' }
    const existing = findAuthUserByEmail(ctx, profile.email)
    if (existing) {
      if (!profile.authoritative) return { ok: false, reason: 'account_exists' }
      if (existing.email_verified_at === null) {
        reclaimAccount(ctx, existing.id, onReclaim)
      } else if (ctx.db.get(`SELECT 1 FROM auth_identities WHERE user_id = ? AND provider = 'google'`, existing.id) !== undefined) {
        return { ok: false, reason: 'account_exists' }
      }
      user = getAuthUser(ctx, existing.id)
    } else {
      user = createAuthUser(ctx, { email: profile.email, emailVerified: profile.authoritative, providerName: profile.name })
    }
    ctx.db.run(
      `INSERT INTO auth_identities (id, user_id, provider, provider_subject, email, created_at, last_sign_in_at) VALUES (?, ?, 'google', ?, ?, ?, ?)`,
      ctx.newId(), (user as AuthUserRow).id, profile.subject, profile.email, ctx.now, ctx.now,
    )
  }
  if (!user) return { ok: false, reason: 'account_exists' }
  return {
    ok: true,
    exchangeCode: createToken(ctx, 'oauth_exchange', user.id, { clientChallenge }, AUTH_POLICY.oauthExchangeSeconds),
  }
}

/** Final step of Google sign-in: the SPA presents the code and the S256 challenge of its verifier. */
export function redeemOAuthExchange(ctx: Ctx, code: string | null, presentedChallenge: string): IssuedSession | null {
  // A wrong verifier does not use the code up: only the tab that started the sign-in can finish it.
  const consumed = consumeToken(ctx, 'oauth_exchange', code, { field: 'clientChallenge', value: presentedChallenge })
  if (!consumed || !consumed.userId) return null
  const user = getAuthUser(ctx, consumed.userId)
  if (!user) return null
  recordSignIn(ctx, user, 'google')
  return issueSession(ctx, user, 'google')
}

// ---------------------------------------------------------------- account removal

/**
 * Deletes the account's credentials and identity rows. Callers delete the
 * profile-related data first (see the delete-account route); foreign keys
 * cascade from `auth_users` to everything that references it.
 */
export function deleteAuthUser(ctx: Ctx, userId: string): boolean {
  return ctx.db.run('DELETE FROM auth_users WHERE id = ?', userId).changes > 0
}

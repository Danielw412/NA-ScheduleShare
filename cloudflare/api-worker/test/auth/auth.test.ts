import { beforeEach, describe, expect, test } from 'vitest'
import { AUTH_POLICY, Backend } from '../../src/backend'
import bcrypt from 'bcryptjs'
import { createPasswordKey, derivePasswordKey } from '../../../../src/lib/api/password'
import { credentialFromKey, decoySalt } from '../../src/auth/password'
import { sha256Hex } from '../../src/core/crypto'
import type { GoogleProfile } from '../../src/auth/store'
import { isSupportedEmail } from '../../src/auth/users'
import { allowedRedirect, type AppEnv } from '../../src/env'
import { clientIp, readJson, RequestError } from '../../src/http/respond'
import { wireBackend } from '../../src/wiring'
import { applyMigrations } from '../../src/db/migrate'
import { migrations } from '../../src/db/migrations'
import { openNodeDb, type NodeDb } from '../support/nodeDb'
import { newPassword, passwordKey, verifierOf } from '../support/passwords'

/**
 * Authentication is new code (it replaces Supabase Auth), so there is no
 * oracle to compare against. These tests state the intended behaviour.
 */

const PASSWORD = 'Correct-Horse-9'
const IP = '203.0.113.7'

interface Harness {
  db: NodeDb
  backend: Backend
  /** Moves the clock forward. */
  advance(seconds: number): void
  events(): { event_type: string; subject_user_id: string | null; result: string | null; metadata: Record<string, unknown> }[]
}

function createHarness(): Harness {
  const db = openNodeDb()
  applyMigrations(db, migrations)
  let nowMs = Date.parse('2026-09-01T12:00:00.000Z')
  let last = 0
  const clock = {
    next() {
      last = nowMs > last ? nowMs : last + 1
      return new Date(last).toISOString()
    },
    peek: () => new Date(Math.max(nowMs, last)).toISOString(),
  }
  return {
    db,
    // Wired as in production, so reclaiming an account also revokes what it shared.
    backend: wireBackend(new Backend(db, { hashKey: 'test-hash-key' }, clock)),
    advance: (seconds) => { nowMs = Math.max(nowMs, last) + seconds * 1000 },
    events: () => db
      .all<{ event_type: string; subject_user_id: string | null; result: string | null; metadata: string }>(
        `SELECT event_type, subject_user_id, result, metadata FROM event_logs WHERE event_type <> 'redundant_logs_pruned' ORDER BY created_at`,
      )
      .map((row) => ({ ...row, metadata: JSON.parse(row.metadata) as Record<string, unknown> })),
  }
}

function signUp(harness: Harness, email = 'ada@example.com', password = PASSWORD) {
  const result = harness.backend.signUp({ email, ip: IP, password: newPassword(password) })
  if (!result.ok) throw new Error(`sign-up failed: ${result.reason}`)
  return result.session
}

/** Signs in the way the browser does: ask for the salt, derive the key, present it. */
function signIn(harness: Harness, email: string, password: string) {
  const params = harness.backend.passwordParams({ email, ip: IP })
  if (params.limited) return { limited: true as const }
  const result = harness.backend.signInWithPassword({ email, ip: IP, verifier: verifierOf(passwordKey(password, params.salt)).verifier })
  if (!result.ok && result.reason === 'rate_limited') return { limited: true as const }
  return { limited: false as const, result }
}

const googleProfile = (overrides: Partial<GoogleProfile> = {}): GoogleProfile => ({
  subject: 'google-subject-1', email: 'ada@gmail.com', emailVerified: true, authoritative: true, name: 'Ada Lovelace', ...overrides,
})

function googleSignIn(harness: Harness, profile: GoogleProfile) {
  const result = harness.backend.completeGoogleSignIn(profile, 'client-challenge')
  if (!result.ok) return result
  const session = harness.backend.redeemOAuthExchange(result.exchangeCode, 'client-challenge')
  if (!session) throw new Error('exchange failed')
  return { ok: true as const, session }
}

let harness: Harness
beforeEach(() => {
  harness = createHarness()
})

describe('password credentials', () => {
  test('the key the site derives in the browser is the one the server verifies', async () => {
    // Setting a password: the site sends a key derived with a fresh salt.
    const key = await createPasswordKey(PASSWORD)
    const stored = verifierOf(key)
    expect(stored.salt).toMatch(/^\$2b\$10\$[./A-Za-z0-9]{22}$/)
    expect(stored.verifier).toMatch(/^[0-9a-f]{64}$/)
    // Signing in: the site derives the key again from the stored salt.
    expect(verifierOf((await derivePasswordKey(PASSWORD, stored.salt))!).verifier).toBe(stored.verifier)
    expect(verifierOf((await derivePasswordKey('Wrong-Password-1', stored.salt))!).verifier).not.toBe(stored.verifier)
    // Two accounts with the same password share nothing.
    expect(verifierOf(await createPasswordKey(PASSWORD)).verifier).not.toBe(stored.verifier)
  })

  test('a bcrypt hash from the previous auth system becomes a credential its password still opens', async () => {
    // Supabase Auth (GoTrue) stored `$2a$10$` hashes. This is one for "Correct-Horse-9".
    const migrated = bcrypt.hashSync(PASSWORD, 10).replace(/^\$2b\$/, '$2a$')
    const stored = verifierOf(migrated)
    expect(stored.salt).toBe(`$2b$10$${migrated.slice(7, 29)}`)
    expect(verifierOf((await derivePasswordKey(PASSWORD, stored.salt))!).verifier).toBe(stored.verifier)
    expect(verifierOf((await derivePasswordKey('wrong-password', stored.salt))!).verifier).not.toBe(stored.verifier)
  })

  test('only well-formed bcrypt keys are accepted', () => {
    const key = bcrypt.hashSync(PASSWORD, 10)
    expect(credentialFromKey(key)).not.toBeNull()
    for (const malformed of [null, 42, '', 'not-a-hash', key.slice(0, 59), `${key}x`, key.replace('$2b$', '$3b$'), key.replace(/.$/, '!'), sha256Hex(key)]) {
      expect(credentialFromKey(malformed)).toBeNull()
    }
  })

  test('the site refuses a salt it cannot use instead of sending anything', async () => {
    expect(await derivePasswordKey(PASSWORD, '')).toBeNull()
    expect(await derivePasswordKey(PASSWORD, 'not-a-salt')).toBeNull()
    // A cost that would freeze the page.
    expect(await derivePasswordKey(PASSWORD, '$2b$31$abcdefghijklmnopqrstuu')).toBeNull()
  })

  test('the salt request does not reveal whether an address has an account or a password', () => {
    signUp(harness, 'ada@example.com')
    googleSignIn(harness, googleProfile({ email: 'google-only@gmail.com', subject: 'google-subject-9' }))
    const saltFor = (email: string) => {
      const params = harness.backend.passwordParams({ email, ip: IP })
      if (params.limited) throw new Error('limited')
      return params.salt
    }
    const real = saltFor('Ada@Example.com')
    const stored = harness.db.get<{ password_salt: string }>(`SELECT password_salt FROM auth_users WHERE email_normalized = 'ada@example.com'`)
    expect(real).toBe(stored?.password_salt)
    const unknown = saltFor('nobody@example.com')
    const googleOnly = saltFor('google-only@gmail.com')
    for (const salt of [real, unknown, googleOnly]) expect(salt).toMatch(/^\$2b\$10\$[./A-Za-z0-9]{22}$/)
    // Decoys are stable for an address, differ between addresses, and work as bcrypt salts.
    expect(saltFor('NOBODY@example.com')).toBe(unknown)
    expect(new Set([real, unknown, googleOnly]).size).toBe(3)
    expect(passwordKey(PASSWORD, unknown).startsWith(unknown)).toBe(true)
    expect(decoySalt('another-key', 'nobody@example.com')).not.toBe(unknown)
    // Nothing is written for an unknown address except the rate-limit counter.
    expect(harness.db.value<number>('SELECT count(*) FROM auth_users')).toBe(2)
  })
})

describe('sign-up and sign-in', () => {
  test('sign-up creates the account, profile and moderation rows and returns a session', () => {
    const session = signUp(harness, '  Ada@Example.com ')
    expect(session.user.email).toBe('Ada@Example.com')
    expect(session.token).toMatch(/^ss_[A-Za-z0-9_-]{43}$/)
    expect(harness.backend.session(session.token)).toEqual({ user: session.user, recovery: false })
    const profile = harness.db.get<{ full_name: string; onboarding_completed: number }>('SELECT full_name, onboarding_completed FROM profiles WHERE id = ?', session.user.id)
    expect(profile).toEqual({ full_name: 'New Student', onboarding_completed: 0 })
    expect(harness.db.get('SELECT 1 AS present FROM account_moderation WHERE user_id = ?', session.user.id)).toEqual({ present: 1 })
    // The token itself is never stored.
    const stored = harness.db.all<{ token_hash: string }>('SELECT token_hash FROM auth_sessions')
    expect(stored).toHaveLength(1)
    expect(stored[0].token_hash).not.toContain(session.token)
    expect(harness.events().map((event) => event.event_type)).toEqual(['account_created'])
  })

  test('an email can be registered once, regardless of case', () => {
    signUp(harness, 'ada@example.com')
    expect(harness.backend.signUp({ email: 'ADA@example.com', ip: IP, password: newPassword(PASSWORD) })).toEqual({ ok: false, reason: 'user_already_exists' })
  })

  test('the correct password signs in and is logged; a wrong one is refused and logged without the address', () => {
    const { user } = signUp(harness)
    const good = signIn(harness, 'ADA@example.com', PASSWORD)
    expect(good.limited === false && good.result.ok).toBe(true)
    // A successful sign-in stamps the profile, as the browser-reported event did before.
    expect(harness.db.get<{ stamped: number }>('SELECT last_login_at IS NOT NULL AND last_active_at IS NOT NULL AS stamped FROM profiles WHERE id = ?', user.id)).toEqual({ stamped: 1 })
    const bad = signIn(harness, 'ada@example.com', 'Wrong-Password-1')
    expect(bad.limited === false && bad.result).toEqual({ ok: false, reason: 'invalid_credentials' })
    const unknown = signIn(harness, 'nobody@example.com', PASSWORD)
    expect(unknown.limited === false && unknown.result).toEqual({ ok: false, reason: 'invalid_credentials' })

    const events = harness.events()
    expect(events.map((event) => event.event_type)).toEqual(['account_created', 'login_succeeded', 'login_failed', 'login_failed'])
    expect(events[1]).toMatchObject({ subject_user_id: user.id, result: 'succeeded', metadata: { provider: 'password' } })
    expect(events[2].subject_user_id).toBe(user.id)
    expect(events[3].subject_user_id).toBeNull()
    expect(JSON.stringify(events)).not.toContain('example.com')
  })

  test('a suspended account still receives a session so the app can show why, and the sign-in is logged as blocked', () => {
    const { user } = signUp(harness)
    harness.db.run(`UPDATE account_moderation SET suspended_at = ?, suspension_reason = 'Abuse' WHERE user_id = ?`, '2026-09-01T00:00:00.000Z', user.id)
    const attempt = signIn(harness, 'ada@example.com', PASSWORD)
    expect(attempt.limited === false && attempt.result.ok).toBe(true)
    expect(harness.events().at(-1)).toMatchObject({ event_type: 'login_blocked_suspended', result: 'blocked' })
  })

  test('what the database stores is not enough to sign in', () => {
    signUp(harness)
    const stored = harness.db.get<{ password_salt: string; password_verifier: string }>('SELECT password_salt, password_verifier FROM auth_users')!
    // The key is never stored, only its SHA-256.
    const key = passwordKey(PASSWORD, stored.password_salt)
    expect(JSON.stringify(stored)).not.toContain(key.slice(29))
    expect(stored.password_verifier).toBe(sha256Hex(key))
    // The stored verifier is not a key, and presenting it as the proof does not match either.
    expect(credentialFromKey(stored.password_verifier)).toBeNull()
    expect(harness.backend.signInWithPassword({ email: 'ada@example.com', ip: IP, verifier: sha256Hex(stored.password_verifier) }))
      .toEqual({ ok: false, reason: 'invalid_credentials' })
    expect(harness.backend.signInWithPassword({ email: 'ada@example.com', ip: IP, verifier: stored.password_verifier }).ok).toBe(true)
  })

  test('an account without a password cannot be signed in to with one', () => {
    googleSignIn(harness, googleProfile())
    const attempt = signIn(harness, 'ada@gmail.com', PASSWORD)
    expect(attempt.limited === false && attempt.result).toEqual({ ok: false, reason: 'invalid_credentials' })
    // Not even with the placeholder the comparison uses internally.
    expect(harness.backend.signInWithPassword({ email: 'ada@gmail.com', ip: IP, verifier: '0'.repeat(64) })).toEqual({ ok: false, reason: 'invalid_credentials' })
  })

  test('sign-up is rate limited per address', () => {
    const limit = AUTH_POLICY.limits.signUpPerIp.max
    const password = newPassword(PASSWORD)
    for (let attempt = 0; attempt < limit; attempt += 1) {
      expect(harness.backend.signUp({ email: `student${attempt}@example.com`, ip: IP, password }).ok).toBe(true)
    }
    expect(harness.backend.signUp({ email: 'one-too-many@example.com', ip: IP, password })).toEqual({ ok: false, reason: 'rate_limited' })
    expect(harness.backend.signUp({ email: 'elsewhere@example.com', ip: '198.51.100.9', password }).ok).toBe(true)
  })

  test('repeated attempts are rate limited per address and per email, and the block is logged', () => {
    signUp(harness)
    const limit = AUTH_POLICY.limits.signInPerEmail.max
    const wrong = sha256Hex('wrong')
    for (let attempt = 0; attempt < limit; attempt += 1) {
      expect(harness.backend.signInWithPassword({ email: 'ada@example.com', ip: `198.51.100.${attempt}`, verifier: wrong })).toEqual({ ok: false, reason: 'invalid_credentials' })
    }
    expect(harness.backend.signInWithPassword({ email: 'ada@example.com', ip: '198.51.100.200', verifier: wrong })).toEqual({ ok: false, reason: 'rate_limited' })
    expect(harness.events().at(-1)).toMatchObject({ event_type: 'login_blocked_rate_limit', metadata: { error_category: 'rate_limit' } })
    // Subjects are stored only as keyed hashes.
    const subjects = harness.db.all<{ subject_hash: string }>('SELECT subject_hash FROM auth_rate_limits')
    expect(subjects.every((row) => /^[0-9a-f]{64}$/.test(row.subject_hash))).toBe(true)
    // The window passes and sign-in works again.
    harness.advance(AUTH_POLICY.limits.signInPerEmail.windowSeconds + 1)
    expect(signIn(harness, 'ada@example.com', PASSWORD)).toMatchObject({ limited: false, result: { ok: true } })
  })

  test('salt requests are rate limited per address', () => {
    const limit = AUTH_POLICY.limits.passwordParamsPerIp.max
    for (let attempt = 0; attempt < limit; attempt += 1) {
      expect(harness.backend.passwordParams({ email: 'ada@example.com', ip: IP }).limited).toBe(false)
    }
    expect(harness.backend.passwordParams({ email: 'ada@example.com', ip: IP })).toEqual({ limited: true })
    expect(harness.backend.passwordParams({ email: 'ada@example.com', ip: '198.51.100.9' }).limited).toBe(false)
  })
})

describe('sessions', () => {
  test('unknown, malformed and expired tokens resolve to nothing', () => {
    const session = signUp(harness)
    expect(harness.backend.session(null)).toBeNull()
    expect(harness.backend.session('ss_unknown')).toBeNull()
    expect(harness.backend.session(session.token.slice(3))).toBeNull()
    harness.advance(AUTH_POLICY.sessionIdleSeconds + 1)
    expect(harness.backend.session(session.token)).toBeNull()
    expect(harness.db.all('SELECT 1 FROM auth_sessions')).toHaveLength(0)
  })

  test('use extends the idle expiry but never past the absolute limit', () => {
    const session = signUp(harness)
    const day = 86_400
    for (let elapsed = 0; elapsed < AUTH_POLICY.sessionAbsoluteSeconds - 20 * day; elapsed += 20 * day) {
      harness.advance(20 * day)
      expect(harness.backend.session(session.token)).not.toBeNull()
    }
    harness.advance(20 * day)
    expect(harness.backend.session(session.token)).toBeNull()
  })

  test('signing out ends every session of the account', () => {
    const first = signUp(harness)
    const second = signIn(harness, 'ada@example.com', PASSWORD)
    if (second.limited || !second.result.ok) throw new Error('sign-in failed')
    harness.backend.signOut(first.token)
    expect(harness.backend.session(first.token)).toBeNull()
    expect(harness.backend.session(second.result.session.token)).toBeNull()
    expect(harness.events().at(-1)?.event_type).toBe('logout_all_devices')
  })

  test('an RPC with an ended session is rejected instead of running signed out', () => {
    const session = signUp(harness)
    expect(harness.backend.callRpc({ token: session.token, service: false, name: 'get_my_account_state', args: {} }))
      .toEqual({ ok: true, value: [{ suspended: false, suspension_reason: null, deleted: false }] })
    harness.backend.signOut(session.token)
    expect(harness.backend.callRpc({ token: session.token, service: false, name: 'get_my_account_state', args: {} }))
      .toMatchObject({ ok: false, error: { code: 'session_invalid' } })
    expect(harness.backend.callRpc({ token: null, service: false, name: 'get_my_account_state', args: {} }))
      .toMatchObject({ ok: false, error: { code: '42501' }, authenticated: false })
  })

  test('server-only functions are not reachable through the public RPC entry, even with the service key', () => {
    expect(harness.backend.callRpc({ token: null, service: true, name: 'record_auth_attempt', args: { p_event_type: 'login_failed', p_email: 'a@b.co' } }))
      .toMatchObject({ ok: false, error: { code: 'PGRST202' } })
    expect(harness.backend.callInternal('record_auth_attempt', { p_event_type: 'login_failed', p_email: 'a@b.co' })).toEqual({ ok: true, value: null })
  })
})

describe('password recovery', () => {
  test('a recovery link works once, proves the mailbox, replaces the password and ends other sessions', () => {
    const original = signUp(harness)
    const request = harness.backend.requestPasswordRecovery({ email: 'Ada@example.com', ip: IP })
    expect(request.email).toBe('ada@example.com')
    const recovery = harness.backend.redeemRecoveryToken(request.token)
    expect(recovery?.recovery).toBe(true)
    expect(harness.backend.redeemRecoveryToken(request.token)).toBeNull()
    expect(harness.db.get<{ verified: number }>('SELECT email_verified_at IS NOT NULL AS verified FROM auth_users')).toEqual({ verified: 1 })

    const changed = harness.backend.setRecoveredPassword(recovery!.token, newPassword('Brand-New-Pass-3'))
    expect(changed.ok).toBe(true)
    expect(harness.backend.session(original.token)).toBeNull()
    expect(harness.backend.session(recovery!.token)).toBeNull()
    const oldPassword = signIn(harness, 'ada@example.com', PASSWORD)
    expect(oldPassword.limited === false && oldPassword.result.ok).toBe(false)
    const replacement = signIn(harness, 'ada@example.com', 'Brand-New-Pass-3')
    expect(replacement.limited === false && replacement.result.ok).toBe(true)
    expect(harness.events().map((event) => event.event_type)).toContain('password_reset_completed')
  })

  test('an ordinary session cannot set a password', () => {
    const session = signUp(harness)
    expect(harness.backend.setRecoveredPassword(session.token, newPassword('Brand-New-Pass-3'))).toEqual({ ok: false, reason: 'recovery_session_required' })
    expect(harness.backend.setRecoveredPassword('ss_unknown', newPassword('Brand-New-Pass-3'))).toEqual({ ok: false, reason: 'session_invalid' })
  })

  test('unknown addresses and expired links yield nothing', () => {
    signUp(harness)
    expect(harness.backend.requestPasswordRecovery({ email: 'nobody@example.com', ip: IP })).toEqual({ token: null, email: null })
    const link = harness.backend.requestPasswordRecovery({ email: 'ada@example.com', ip: IP })
    harness.advance(AUTH_POLICY.recoveryTokenSeconds + 1)
    expect(harness.backend.redeemRecoveryToken(link.token)).toBeNull()
  })

  test('requests are limited to one a minute and four an hour per address', () => {
    signUp(harness)
    expect(harness.backend.requestPasswordRecovery({ email: 'ada@example.com', ip: IP }).token).not.toBeNull()
    expect(harness.backend.requestPasswordRecovery({ email: 'ada@example.com', ip: IP }).token).toBeNull()
    expect(harness.events().at(-1)).toMatchObject({ event_type: 'password_reset_failed', metadata: { error_category: 'rate_limit' } })
  })
})

describe('Google sign-in', () => {
  test('a new Google user gets a verified account named after their Google profile', () => {
    const result = googleSignIn(harness, googleProfile())
    expect(result.ok).toBe(true)
    const user = harness.db.get<{ email: string; password_salt: string | null; password_verifier: string | null; verified: number }>('SELECT email, password_salt, password_verifier, email_verified_at IS NOT NULL AS verified FROM auth_users')
    expect(user).toEqual({ email: 'ada@gmail.com', password_salt: null, password_verifier: null, verified: 1 })
    expect(harness.db.get<{ full_name: string }>('SELECT full_name FROM profiles')?.full_name).toBe('Ada Lovelace')
    expect(harness.events().map((event) => event.event_type)).toEqual(['account_created', 'login_succeeded'])
  })

  test('the same Google account signs in to the same user even after its email changes', () => {
    const first = googleSignIn(harness, googleProfile())
    const second = googleSignIn(harness, googleProfile({ email: 'renamed@gmail.com' }))
    expect(first.ok && second.ok && first.session.user.id === second.session.user.id).toBe(true)
    expect(harness.db.all('SELECT 1 FROM auth_users')).toHaveLength(1)
  })

  test('the exchange code works once and only with the verifier of the browser that started the flow', () => {
    const started = harness.backend.completeGoogleSignIn(googleProfile(), 'client-challenge')
    if (!started.ok) throw new Error('unexpected')
    expect(harness.backend.redeemOAuthExchange(started.exchangeCode, 'someone-else')).toBeNull()

    const again = harness.backend.completeGoogleSignIn(googleProfile(), 'client-challenge')
    if (!again.ok) throw new Error('unexpected')
    expect(harness.backend.redeemOAuthExchange(again.exchangeCode, 'client-challenge')).not.toBeNull()
    expect(harness.backend.redeemOAuthExchange(again.exchangeCode, 'client-challenge')).toBeNull()
    harness.advance(AUTH_POLICY.oauthExchangeSeconds + 1)
    const expired = harness.backend.completeGoogleSignIn(googleProfile(), 'client-challenge')
    if (!expired.ok) throw new Error('unexpected')
    harness.advance(AUTH_POLICY.oauthExchangeSeconds + 1)
    expect(harness.backend.redeemOAuthExchange(expired.exchangeCode, 'client-challenge')).toBeNull()
  })

  test('linking to a proven account keeps its password and sessions', () => {
    const session = signUp(harness, 'ada@gmail.com')
    harness.db.run('UPDATE auth_users SET email_verified_at = ?', '2026-08-01T00:00:00.000Z')
    const result = googleSignIn(harness, googleProfile())
    expect(result.ok && result.session.user.id).toBe(session.user.id)
    expect(harness.backend.session(session.token)).not.toBeNull()
    const password = signIn(harness, 'ada@gmail.com', PASSWORD)
    expect(password.limited === false && password.result.ok).toBe(true)
  })

  test('linking to an unproven account locks out whoever created it', () => {
    // Anyone can register an address they do not own, because sign-up does not verify email.
    const squatter = signUp(harness, 'ada@gmail.com')
    const pendingReset = harness.backend.requestPasswordRecovery({ email: 'ada@gmail.com', ip: IP })
    let reclaimed: string | null = null
    harness.backend.reclaimHook = (_ctx, userId) => { reclaimed = userId }

    const owner = googleSignIn(harness, googleProfile())
    expect(owner.ok && owner.session.user.id).toBe(squatter.user.id)
    expect(reclaimed).toBe(squatter.user.id)
    expect(harness.backend.session(squatter.token)).toBeNull()
    expect(harness.backend.redeemRecoveryToken(pendingReset.token)).toBeNull()
    const password = signIn(harness, 'ada@gmail.com', PASSWORD)
    expect(password.limited === false && password.result.ok).toBe(false)
    expect(harness.db.get<{ password_salt: string | null; password_verifier: string | null; verified: number }>('SELECT password_salt, password_verifier, email_verified_at IS NOT NULL AS verified FROM auth_users'))
      .toEqual({ password_salt: null, password_verifier: null, verified: 1 })
  })

  test('Google is not trusted for mailboxes it does not host, and unverified Google emails are refused', () => {
    signUp(harness, 'ada@school.example')
    expect(googleSignIn(harness, googleProfile({ email: 'ada@school.example', authoritative: false }))).toEqual({ ok: false, reason: 'account_exists' })
    expect(googleSignIn(harness, googleProfile({ subject: 'other', email: 'new@gmail.com', emailVerified: false }))).toEqual({ ok: false, reason: 'google_email_unverified' })
    // A brand-new address from a non-authoritative provider gets an account whose email is not treated as proven.
    const created = googleSignIn(harness, googleProfile({ subject: 'third', email: 'grace@other.example', authoritative: false }))
    expect(created.ok).toBe(true)
    expect(harness.db.get<{ verified: number }>(`SELECT email_verified_at IS NOT NULL AS verified FROM auth_users WHERE email = 'grace@other.example'`)).toEqual({ verified: 0 })
  })

  test('the state token is single-use and expires', () => {
    const payload = { redirectTo: 'https://schedule.naclubs.net/', googleVerifier: 'v', nonce: 'n', clientChallenge: 'c', browserBinding: 'b' }
    const state = harness.backend.createOAuthState(payload)
    // A request without the matching browser cookie gets nothing and does not use the state up.
    expect(harness.backend.consumeOAuthState(state, 'another-browser')).toBeNull()
    expect(harness.backend.consumeOAuthState(state, 'b')).toEqual(payload)
    expect(harness.backend.consumeOAuthState(state, 'b')).toBeNull()
    const stale = harness.backend.createOAuthState(payload)
    harness.advance(AUTH_POLICY.oauthStateSeconds + 1)
    expect(harness.backend.consumeOAuthState(stale, 'b')).toBeNull()
  })

  test('the exchange code can only be redeemed by the tab that started the sign-in, and a wrong attempt does not spend it', () => {
    const result = harness.backend.completeGoogleSignIn(googleProfile(), 'client-challenge')
    if (!result.ok) throw new Error('unexpected')
    expect(harness.backend.redeemOAuthExchange(result.exchangeCode, 'someone-elses-challenge')).toBeNull()
    expect(harness.backend.redeemOAuthExchange(result.exchangeCode, 'client-challenge')?.user.email).toBe('ada@gmail.com')
    expect(harness.backend.redeemOAuthExchange(result.exchangeCode, 'client-challenge')).toBeNull()
  })

  test('an address that changed hands at Google is refused rather than given the previous holder\'s account', () => {
    const first = googleSignIn(harness, googleProfile({ subject: 'original-holder', email: 'student@school.example' }))
    expect(first.ok).toBe(true)
    // Same address, a different Google account (the school reissued it).
    expect(googleSignIn(harness, googleProfile({ subject: 'new-holder', email: 'student@school.example' }))).toEqual({ ok: false, reason: 'account_exists' })
    // The original holder still signs in.
    expect(googleSignIn(harness, googleProfile({ subject: 'original-holder', email: 'student@school.example' })).ok).toBe(true)
  })

  test('addresses outside plain ASCII are refused everywhere', () => {
    for (const email of ['ada@example.com', 'a.b+c@sub.school.example', "o'neil@example.org"]) expect(isSupportedEmail(email)).toBe(true)
    // Lowercasing these would name a different mailbox than the one mail is delivered to.
    for (const email of ['ada@ex\u0130mple.com', 'ad\u0430@example.com', 'ada@example', 'ada@@example.com', 'ada @example.com', 'ada@example..com', '@example.com', `${'a'.repeat(250)}@example.com`]) {
      expect(isSupportedEmail(email)).toBe(false)
    }
    expect(googleSignIn(harness, googleProfile({ email: 'ada@ex\u0130mple.com' }))).toEqual({ ok: false, reason: 'unsupported_email' })
  })
})

describe('reset-link sessions', () => {
  function recoverySession(email = 'ada@example.com') {
    const request = harness.backend.requestPasswordRecovery({ email, ip: IP })
    const session = harness.backend.redeemRecoveryToken(request.token)
    if (!session) throw new Error('no recovery session')
    return session
  }

  test('can set a password and nothing else', () => {
    signUp(harness)
    const recovery = recoverySession()
    // Not an account session for any function, including ones every signed-in user may call ...
    for (const name of ['get_my_profile', 'get_my_account_state', 'is_current_user_admin', 'get_or_create_schedule_share']) {
      expect(harness.backend.callRpc({ token: recovery.token, service: false, name, args: {} }))
        .toMatchObject({ ok: false, error: { code: 'recovery_session' } })
    }
    // ... nor for the routes that guard profile pictures and administrator tools.
    expect(harness.backend.access(recovery.token)).toBeNull()
    expect(harness.backend.session(recovery.token)).toMatchObject({ recovery: true })
    expect(harness.backend.setRecoveredPassword(recovery.token, newPassword('Brand-New-Pass-3')).ok).toBe(true)
  })

  test('end after half an hour whether or not they are used', () => {
    signUp(harness)
    const recovery = recoverySession()
    harness.advance(AUTH_POLICY.recoverySessionSeconds - 60)
    expect(harness.backend.session(recovery.token)).not.toBeNull()
    harness.advance(61)
    expect(harness.backend.session(recovery.token)).toBeNull()
    expect(harness.backend.setRecoveredPassword(recovery.token, newPassword('Brand-New-Pass-3'))).toEqual({ ok: false, reason: 'session_invalid' })
  })

  test('cannot sign the account out everywhere', () => {
    googleSignIn(harness, googleProfile({ email: 'ada@example.com' }))
    const ordinary = googleSignIn(harness, googleProfile({ email: 'ada@example.com' }))
    if (!ordinary.ok) throw new Error('unexpected')
    const recovery = recoverySession()
    harness.backend.signOut(recovery.token)
    expect(harness.backend.session(recovery.token)).toBeNull()
    expect(harness.backend.session(ordinary.session.token)).not.toBeNull()
    expect(harness.events().map((event) => event.event_type)).not.toContain('logout_all_devices')
  })

  test('requesting another link does not cancel the one already sent', () => {
    // A proven account (an unproven one is reclaimed on first use of a link, which ends every other link).
    googleSignIn(harness, googleProfile({ email: 'ada@example.com' }))
    const first = harness.backend.requestPasswordRecovery({ email: 'ada@example.com', ip: IP })
    harness.advance(61)
    const second = harness.backend.requestPasswordRecovery({ email: 'ada@example.com', ip: '198.51.100.77' })
    expect(second.token).not.toBeNull()
    expect(harness.backend.redeemRecoveryToken(first.token)).not.toBeNull()
    // Setting the password ends every outstanding link.
    const recovery = harness.backend.redeemRecoveryToken(second.token)
    harness.advance(61)
    const third = harness.backend.requestPasswordRecovery({ email: 'ada@example.com', ip: IP })
    expect(harness.backend.setRecoveredPassword(recovery!.token, newPassword('Brand-New-Pass-3')).ok).toBe(true)
    expect(harness.backend.redeemRecoveryToken(third.token)).toBeNull()
  })
})

describe('reclaiming an account whose address was never proven', () => {
  /** A squatter's account with a schedule, a share link, access it granted and access it was given. */
  function squattedAccount() {
    const squatter = signUp(harness, 'ada@gmail.com')
    const friend = signUp(harness, 'friend@example.com')
    const db = harness.db
    db.run(`UPDATE profiles SET onboarding_completed = 1, grade = 10 WHERE id IN (?, ?)`, squatter.user.id, friend.user.id)
    db.run(`INSERT INTO schedule_share_links (id, owner_id, token, enabled, created_at, updated_at) VALUES ('link-1', ?, '99300000-0000-4000-8000-000000000001', 1, '2026-09-01T00:00:00.000Z', '2026-09-01T00:00:00.000Z')`, squatter.user.id)
    for (const [owner, viewer] of [[squatter.user.id, friend.user.id], [friend.user.id, squatter.user.id]]) {
      db.run(`INSERT INTO schedule_access_grants (owner_id, viewer_id, granted_via, granted_at, revoked_at, updated_at) VALUES (?, ?, 'manual', '2026-09-01T00:00:00.000Z', NULL, '2026-09-01T00:00:00.000Z')`, owner, viewer)
    }
    db.run(`INSERT INTO schedule_access_requests (id, requester_id, owner_id, status, created_at, updated_at) VALUES ('request-1', ?, ?, 'pending', '2026-09-01T00:00:00.000Z', '2026-09-01T00:00:00.000Z')`, friend.user.id, squatter.user.id)
    return { squatter, friend }
  }

  function sharedState() {
    return {
      link: harness.db.get<{ token: string; enabled: number }>('SELECT token, enabled FROM schedule_share_links'),
      activeGrants: harness.db.value<number>('SELECT count(*) FROM schedule_access_grants WHERE revoked_at IS NULL'),
      pendingRequests: harness.db.value<number>(`SELECT count(*) FROM schedule_access_requests WHERE status = 'pending'`),
    }
  }

  test('a Google sign-in by the mailbox owner ends everything the previous holder set up', () => {
    const { squatter } = squattedAccount()
    const owner = googleSignIn(harness, googleProfile())
    expect(owner.ok && owner.session.user.id).toBe(squatter.user.id)
    const state = sharedState()
    // The old share URL can never work again: a new token, switched off.
    expect(state.link?.token).not.toBe('99300000-0000-4000-8000-000000000001')
    expect(state.link?.enabled).toBe(0)
    expect(state.activeGrants).toBe(0)
    expect(state.pendingRequests).toBe(0)
    expect(harness.events().map((event) => event.event_type)).toEqual(expect.arrayContaining(['share_link_regenerated', 'schedule_access_revoked', 'account_reclaimed']))
  })

  test('a reset link does the same and unlinks Google accounts attached before the proof', () => {
    // Someone whose Google account lists an address Google does not host gets an unproven account ...
    const former = googleSignIn(harness, googleProfile({ subject: 'former-holder', email: 'ada@school.example', authoritative: false }))
    if (!former.ok) throw new Error('unexpected')
    expect(harness.db.value<number>('SELECT count(*) FROM auth_identities')).toBe(1)
    // ... and the real mailbox owner resets the password.
    const request = harness.backend.requestPasswordRecovery({ email: 'ada@school.example', ip: IP })
    const recovery = harness.backend.redeemRecoveryToken(request.token)
    expect(recovery).not.toBeNull()
    expect(harness.backend.session(former.session.token)).toBeNull()
    expect(harness.db.value<number>('SELECT count(*) FROM auth_identities')).toBe(0)
    // The former holder cannot come back through Google, by the old link or by the address.
    expect(googleSignIn(harness, googleProfile({ subject: 'former-holder', email: 'ada@school.example', authoritative: false })))
      .toEqual({ ok: false, reason: 'account_exists' })
  })

  test('a proven account is not reclaimed again: a later reset keeps its sharing', () => {
    const { squatter } = squattedAccount()
    harness.db.run('UPDATE auth_users SET email_verified_at = ? WHERE id = ?', '2026-09-01T00:00:00.000Z', squatter.user.id)
    const before = sharedState()
    const request = harness.backend.requestPasswordRecovery({ email: 'ada@gmail.com', ip: IP })
    expect(harness.backend.redeemRecoveryToken(request.token)).not.toBeNull()
    expect(sharedState()).toEqual(before)
  })
})

describe('elevated access needs a proven address', () => {
  function admin() {
    const session = googleSignIn(harness, googleProfile({ subject: 'admin-subject', email: 'danielruoqiao@gmail.com' }))
    if (!session.ok) throw new Error('unexpected')
    harness.db.run(`UPDATE profiles SET onboarding_completed = 1, grade = 12 WHERE id = ?`, session.session.user.id)
    harness.db.run(`INSERT INTO user_roles (user_id, role) VALUES (?, 'administrator')`, session.session.user.id)
    return session.session
  }
  const call = (token: string, name: string, args: Record<string, unknown>) => harness.backend.callRpc({ token, service: false, name, args })

  test('imported privileges stay dormant until the account proves its mailbox', () => {
    const session = signUp(harness, 'old-admin@school.example')
    harness.db.run(`INSERT INTO user_roles (user_id, role) VALUES (?, 'administrator')`, session.user.id)
    harness.db.run('INSERT INTO super_admins (user_id) VALUES (?)', session.user.id)
    expect(harness.backend.access(session.token)).toMatchObject({ admin: false, superAdmin: false })
  })

  test('an administrator cannot promote an account that only claims an address', () => {
    const administrator = admin()
    const squatter = signUp(harness, 'principal@school.example')
    harness.db.run(`UPDATE profiles SET onboarding_completed = 1, grade = 12 WHERE id = ?`, squatter.user.id)
    expect(call(administrator.token, 'admin_promote_user', { p_user_id: squatter.user.id, p_reason: 'Staff member' }))
      .toMatchObject({ ok: false, error: { code: '22023', message: 'email_not_verified' } })
    expect(call(administrator.token, 'super_admin_add', { p_email: 'principal@school.example' }))
      .toMatchObject({ ok: false, error: { code: '22023', message: 'email_not_verified' } })
    expect(harness.db.value<number>(`SELECT count(*) FROM user_roles WHERE user_id = ?`, squatter.user.id)).toBe(0)
    expect(harness.db.value<number>(`SELECT count(*) FROM super_admins WHERE user_id = ?`, squatter.user.id)).toBe(0)

    // Once the address is proven the same grants succeed.
    harness.db.run('UPDATE auth_users SET email_verified_at = ? WHERE id = ?', '2026-09-01T00:00:00.000Z', squatter.user.id)
    expect(call(administrator.token, 'admin_promote_user', { p_user_id: squatter.user.id, p_reason: 'Staff member' }).ok).toBe(true)
    expect(call(administrator.token, 'super_admin_add', { p_email: 'principal@school.example' }).ok).toBe(true)
  })
})

describe('abuse limits', () => {
  const rows = (table: string) => harness.db.value<number>(`SELECT count(*) FROM ${table}`) ?? 0

  test('an address over its sign-in limit causes no further writes and cannot lock an account', () => {
    signUp(harness)
    const wrong = sha256Hex('wrong')
    const attacker = '198.51.100.50'
    for (let attempt = 0; attempt < AUTH_POLICY.limits.signInPerIp.max; attempt += 1) {
      harness.backend.signInWithPassword({ email: `victim${attempt}@example.com`, ip: attacker, verifier: wrong })
    }
    const before = { limits: rows('auth_rate_limits'), events: rows('event_logs') }
    for (let attempt = 0; attempt < 30; attempt += 1) {
      expect(harness.backend.signInWithPassword({ email: `other${attempt}@example.com`, ip: attacker, verifier: wrong })).toEqual({ ok: false, reason: 'rate_limited' })
      expect(harness.backend.signInWithPassword({ email: 'ada@example.com', ip: attacker, verifier: wrong })).toEqual({ ok: false, reason: 'rate_limited' })
    }
    expect({ limits: rows('auth_rate_limits'), events: rows('event_logs') }).toEqual(before)
    // The blocked address never touched the account's own counters, so its owner signs in normally.
    expect(signIn(harness, 'ada@example.com', PASSWORD)).toMatchObject({ limited: false, result: { ok: true } })
  })

  test('one client guessing at one account is stopped after ten tries without locking out other clients', () => {
    signUp(harness)
    const wrong = sha256Hex('wrong')
    for (let attempt = 0; attempt < AUTH_POLICY.limits.signInPerEmailAndIp.max; attempt += 1) {
      expect(harness.backend.signInWithPassword({ email: 'ada@example.com', ip: '198.51.100.60', verifier: wrong })).toEqual({ ok: false, reason: 'invalid_credentials' })
    }
    expect(harness.backend.signInWithPassword({ email: 'ada@example.com', ip: '198.51.100.60', verifier: wrong })).toEqual({ ok: false, reason: 'rate_limited' })
    expect(signIn(harness, 'ada@example.com', PASSWORD)).toMatchObject({ limited: false, result: { ok: true } })
  })

  test('the email digest in authentication logs is keyed', () => {
    harness.backend.signInWithPassword({ email: 'ada@example.com', ip: IP, verifier: sha256Hex('wrong') })
    const logged = harness.events().find((event) => event.event_type === 'login_failed')
    expect(logged?.metadata.email_hash).toMatch(/^[0-9a-f]{64}$/)
    expect(logged?.metadata.email_hash).not.toBe(sha256Hex('ada@example.com'))
  })

  test('browsers cannot claim server-recorded authentication events, or store personal data in event metadata', () => {
    const session = signUp(harness)
    const record = (event: string, metadata: Record<string, unknown> = {}) =>
      harness.backend.callRpc({ token: session.token, service: false, name: 'record_authenticated_event', args: { p_event_type: event, p_result: 'succeeded', p_metadata: metadata } })
    for (const event of ['login_succeeded', 'login_blocked_suspended', 'logout_all_devices', 'password_reset_completed', 'password_reset_failed']) {
      expect(record(event)).toMatchObject({ ok: false, error: { code: '22023', message: 'unsupported_authenticated_event' } })
    }
    expect(record('schedule_replaced', { added_count: 2, email: 'ada@example.com', full_name: 'Ada', password_key: 'x', nested: { access_token: 'y', kept: true } }).ok).toBe(true)
    expect(harness.events().at(-1)).toMatchObject({ event_type: 'schedule_replaced', metadata: { added_count: 2, nested: { kept: true } } })
    expect(JSON.stringify(harness.events().at(-1))).not.toMatch(/example\.com|password_key|access_token|full_name/)
  })
})

describe('request handling', () => {
  const requestFrom = (address: string | null) => new Request('https://api.test/', { headers: address === null ? {} : { 'CF-Connecting-IP': address } })

  test('rate-limit keys group an IPv6 network and never trust a missing address', () => {
    expect(clientIp(requestFrom('203.0.113.7'))).toBe('203.0.113.7')
    expect(clientIp(requestFrom('2001:0db8:85a3:0001:1111:2222:3333:4444'))).toBe('2001:db8:85a3:1::/64')
    expect(clientIp(requestFrom('2001:db8:85a3:1:ffff:ffff:ffff:ffff'))).toBe('2001:db8:85a3:1::/64')
    expect(clientIp(requestFrom('2001:db8::1'))).toBe('2001:db8:0:0::/64')
    expect(clientIp(requestFrom('::1'))).toBe('0:0:0:0::/64')
    expect(clientIp(requestFrom(null))).toBe('unknown')
    expect(clientIp(requestFrom('x'.repeat(60)))).toBe('unknown')
  })

  test('a request body must be declared as JSON, so other sites cannot post without a preflight', async () => {
    const post = (contentType: string | null, body = '{"email":"ada@example.com"}') =>
      new Request('https://api.test/auth/recover', { method: 'POST', body, headers: contentType === null ? {} : { 'Content-Type': contentType } })
    expect(await readJson(post('application/json'), 1024)).toEqual({ email: 'ada@example.com' })
    expect(await readJson(post('application/json; charset=utf-8'), 1024)).toEqual({ email: 'ada@example.com' })
    for (const contentType of ['text/plain', 'application/x-www-form-urlencoded', 'multipart/form-data']) {
      await expect(readJson(post(contentType), 1024)).rejects.toBeInstanceOf(RequestError)
    }
    expect(await readJson(new Request('https://api.test/rpc/x', { method: 'POST' }), 1024)).toBeUndefined()
  })

  test('sign-in and reset links may only return to the exact configured pages', () => {
    const env = { ALLOWED_REDIRECTS: 'https://schedule.naclubs.net/,https://danielw412.github.io/NA-ScheduleShare/' } as AppEnv
    expect(allowedRedirect(env, 'https://schedule.naclubs.net/')).toBe('https://schedule.naclubs.net/')
    expect(allowedRedirect(env, 'https://danielw412.github.io/NA-ScheduleShare/')).toBe('https://danielw412.github.io/NA-ScheduleShare/')
    for (const target of [
      'https://schedule.naclubs.net/other/page', 'https://schedule.naclubs.net/?next=https://evil.example',
      'https://schedule.naclubs.net/#x', 'https://danielw412.github.io/', 'https://danielw412.github.io/Another-Project/',
      'https://evil.example/', 'https://user@schedule.naclubs.net/', 'http://schedule.naclubs.net/', 'javascript:alert(1)', null,
    ]) {
      expect(allowedRedirect(env, target)).toBeNull()
    }
  })
})

describe('elevated administrator bootstrap', () => {
  test('the bootstrap address grants elevated access only once the mailbox is proven', () => {
    const squatter = signUp(harness, 'danielruoqiao@gmail.com')
    const asSquatter = harness.backend.callRpc({ token: squatter.token, service: false, name: 'is_current_user_super_admin', args: {} })
    expect(asSquatter).toEqual({ ok: true, value: false })

    const owner = googleSignIn(harness, googleProfile({ email: 'danielruoqiao@gmail.com' }))
    if (!owner.ok) throw new Error('unexpected')
    expect(harness.backend.callRpc({ token: owner.session.token, service: false, name: 'is_current_user_super_admin', args: {} }))
      .toEqual({ ok: true, value: true })
  })
})

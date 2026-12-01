import type { Ctx } from '../core/context'
import { charLength, normalizeDisplay, pgLower, trimSpaces } from '../core/normalize'
import { insertModeration } from '../tables/accountModeration'
import { insertProfile } from '../tables/profiles'
import type { PasswordCredential } from './password'

export interface AuthUserRow {
  id: string
  email: string
  email_normalized: string
  password_salt: string | null
  password_verifier: string | null
  email_verified_at: string | null
  provider_name: string | null
  created_at: string
  updated_at: string
  last_sign_in_at: string | null
}

/**
 * The addresses this system accepts: printable ASCII, one `@`, a dotted
 * domain. Internationalised addresses are refused on purpose. Lowercasing a
 * non-ASCII domain can produce a different domain than the one mail is
 * delivered to, and the account lookup, the reset email and the privilege
 * checks must all mean the same mailbox.
 */
const SUPPORTED_EMAIL = /^[\x21-\x3f\x41-\x7e]+@[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?\.[A-Za-z][A-Za-z0-9-]*[A-Za-z0-9]$/

export function isSupportedEmail(email: string): boolean {
  return email.length <= 254 && SUPPORTED_EMAIL.test(email) && !email.includes('..')
}

/** The lookup form of an email address: trimmed and lowercased. */
export function normalizeEmail(email: string): string {
  return pgLower(trimSpaces(email))
}

export function findAuthUserByEmail(ctx: Ctx, email: string): AuthUserRow | undefined {
  return ctx.db.get<AuthUserRow>('SELECT * FROM auth_users WHERE email_normalized = ?', normalizeEmail(email))
}

export function getAuthUser(ctx: Ctx, id: string): AuthUserRow | undefined {
  return ctx.db.get<AuthUserRow>('SELECT * FROM auth_users WHERE id = ?', id)
}

export interface NewAuthUser {
  id?: string
  email: string
  password?: PasswordCredential | null
  /** Whether the mailbox is already proven (Google sign-in). Password sign-up is not proof. */
  emailVerified?: boolean
  /** A display name suggested by the identity provider. */
  providerName?: string | null
}

/**
 * Creates an account together with its profile and moderation rows, which is
 * what the `on_auth_user_created` trigger did. The profile starts as
 * "New Student" unless the identity provider supplied a usable name.
 */
export function createAuthUser(ctx: Ctx, input: NewAuthUser): AuthUserRow {
  const id = input.id ?? ctx.newId()
  const email = trimSpaces(input.email)
  ctx.db.run(
    `INSERT INTO auth_users (id, email, email_normalized, password_salt, password_verifier, email_verified_at, provider_name, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    id, email, normalizeEmail(email), input.password?.salt ?? null, input.password?.verifier ?? null, input.emailVerified ? ctx.now : null,
    input.providerName ?? null, ctx.now, ctx.now,
  )
  insertProfile(ctx, { id, fullName: initialProfileName(input.providerName) })
  insertModeration(ctx, id)
  return getAuthUser(ctx, id) as AuthUserRow
}

/** A provider name is used only when it satisfies the profile name rule (2 to 100 characters). */
function initialProfileName(providerName: string | null | undefined): string {
  if (!providerName) return 'New Student'
  const length = charLength(normalizeDisplay(providerName))
  return length >= 2 && length <= 100 ? providerName : 'New Student'
}

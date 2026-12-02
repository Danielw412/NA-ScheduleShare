import { createHash } from 'node:crypto'
import { BCRYPT_COST, credentialCost, credentialFromKey } from '../../src/auth/password'
import { isSupportedEmail, normalizeEmail } from '../../src/auth/users'
import { trimSpaces } from '../../src/core/normalize'
import { MigrationError, type MustResetPassword } from './bundle'
import { convertValue, type ConversionStats } from './convert'

/**
 * Supabase Auth (`auth.users`, `auth.identities`) to `auth_users` and
 * `auth_identities`. The rules are fixed by the cutover plan
 * (`docs/cloudflare-cutover.md`, "Accounts"):
 *
 *  - email: trimmed; `email_normalized` by `normalizeEmail`. An address
 *    `isSupportedEmail` refuses stops the export unless the operator chose to
 *    leave those accounts out.
 *  - password: the Supabase bcrypt hash is the key of the new scheme, so it
 *    converts with `credentialFromKey`; only cost 10 is kept. Anything else
 *    (empty, not bcrypt, another cost) becomes "no password" and the account
 *    is reported as "must reset password". The hash itself never leaves this
 *    module: only the salt and the SHA-256 verifier are returned.
 *  - email_verified_at: only a verified Google identity for the same address,
 *    from a provider authoritative for the mailbox (Gmail, or the Workspace
 *    hosted domain), proves it; the identity's created_at is used. Supabase's
 *    own confirmation timestamps prove nothing (confirmation was off).
 *  - identities: Google only; other providers are counted, not migrated.
 *  - provider_name: `full_name` or `name` from raw_user_meta_data.
 */

/** Columns read from `auth.users`, all as Postgres text. */
export interface SourceAuthUser {
  id: string
  email: string | null
  encrypted_password: string | null
  raw_user_meta_data: string | null
  created_at: string | null
  updated_at: string | null
  last_sign_in_at: string | null
}

/** Columns read from `auth.identities`, all as Postgres text. */
export interface SourceIdentity {
  id: string
  user_id: string
  provider: string
  provider_id: string | null
  identity_data: string | null
  created_at: string | null
  last_sign_in_at: string | null
}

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

export interface AuthIdentityRow {
  id: string
  user_id: string
  provider: 'google'
  provider_subject: string
  email: string | null
  created_at: string
  last_sign_in_at: string | null
}

export interface AuthConversion {
  users: AuthUserRow[]
  identities: AuthIdentityRow[]
  /** Ids of accounts whose address cannot be migrated. */
  unsupportedEmails: string[]
  mustResetPassword: MustResetPassword[]
  passwordsMigrated: number
  emailVerifiedByGoogle: number
  otherIdentities: Record<string, number>
}

const GOOGLE_MAIL_DOMAINS = new Set(['gmail.com', 'googlemail.com'])
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

function parseObject(raw: string | null, where: string): Record<string, unknown> {
  if (raw === null) return {}
  let value: unknown
  try {
    value = JSON.parse(raw)
  } catch {
    throw new MigrationError(`${where}: not valid JSON.`)
  }
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
}

function stringField(object: Record<string, unknown>, key: string): string | null {
  const value = object[key]
  return typeof value === 'string' ? value : null
}

/** The password credential of a Supabase hash, or why there is none. The hash is not kept anywhere. */
export function convertPassword(hash: string | null): { salt: string; verifier: string } | { reason: string } {
  if (hash === null || hash === '') return { reason: 'empty' }
  const credential = credentialFromKey(hash)
  if (!credential) return { reason: 'not_bcrypt' }
  const cost = credentialCost(credential)
  if (cost !== BCRYPT_COST) return { reason: `cost_${cost}` }
  return credential
}

/** The domain Google must host for its `email_verified` claim to prove the mailbox. */
function emailDomain(email: string): string {
  return normalizeEmail(email).slice(normalizeEmail(email).lastIndexOf('@') + 1)
}

/** The hosted-domain claim: `hd` at the top level, or under `custom_claims` where Supabase keeps non-standard claims. */
function hostedDomain(data: Record<string, unknown>): string | null {
  const top = stringField(data, 'hd')
  if (top) return top
  const custom = data.custom_claims
  if (custom !== null && typeof custom === 'object' && !Array.isArray(custom)) return stringField(custom as Record<string, unknown>, 'hd')
  return null
}

/**
 * Whether a Google identity proves the account's address. Mirrors the sign-in
 * rule in `src/auth/google.ts`: `email_verified` true (boolean or "true"),
 * and Google authoritative for the domain (Gmail, or `hd` equal to the domain).
 * In addition the identity's address must be the account's address.
 */
export function googleProvesEmail(accountEmailNormalized: string, data: Record<string, unknown>): boolean {
  const verified = data.email_verified === true || data.email_verified === 'true'
  const identityEmail = stringField(data, 'email')
  if (!verified || identityEmail === null) return false
  if (normalizeEmail(identityEmail) !== accountEmailNormalized) return false
  const domain = emailDomain(accountEmailNormalized)
  const hd = hostedDomain(data)
  return GOOGLE_MAIL_DOMAINS.has(domain) || (hd !== null && hd.toLowerCase() === domain)
}

/** A stable id for an identity whose source id is not a UUID (older Supabase versions used the provider id). */
function identityId(source: SourceIdentity, subject: string): string {
  if (UUID.test(source.id)) return source.id
  const hex = createHash('sha256').update(`google:${subject}`).digest('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-${((Number.parseInt(hex[16], 16) & 3) | 8).toString(16)}${hex.slice(17, 20)}-${hex.slice(20, 32)}`
}

export function convertAuth(users: SourceAuthUser[], identities: SourceIdentity[], stats: ConversionStats): AuthConversion {
  const timestamp = (raw: string | null, where: string) => convertValue('timestamptz', raw, where, stats) as string | null
  const unsupportedEmails: string[] = []
  const mustResetPassword: MustResetPassword[] = []
  const otherIdentities: Record<string, number> = {}
  const googleByUser = new Map<string, SourceIdentity[]>()
  for (const identity of identities) {
    if (identity.provider === 'google') {
      const list = googleByUser.get(identity.user_id) ?? []
      list.push(identity)
      googleByUser.set(identity.user_id, list)
    } else {
      otherIdentities[identity.provider] = (otherIdentities[identity.provider] ?? 0) + 1
    }
  }

  const rows: AuthUserRow[] = []
  const identityRows: AuthIdentityRow[] = []
  let passwordsMigrated = 0
  let emailVerifiedByGoogle = 0
  const byNormalized = new Map<string, string>()
  const duplicates: string[] = []

  for (const user of users) {
    const where = `auth.users (id=${JSON.stringify(user.id)})`
    if (!UUID.test(user.id)) throw new MigrationError(`${where}: id is not a canonical UUID.`)
    const email = user.email === null ? '' : trimSpaces(user.email)
    if (!isSupportedEmail(email)) {
      unsupportedEmails.push(user.id)
      continue
    }
    const emailNormalized = normalizeEmail(email)
    const previous = byNormalized.get(emailNormalized)
    if (previous) duplicates.push(`${previous} / ${user.id}`)
    byNormalized.set(emailNormalized, user.id)

    const google = googleByUser.get(user.id) ?? []
    const password = convertPassword(user.encrypted_password)
    if ('reason' in password) {
      mustResetPassword.push({ userId: user.id, reason: password.reason, hasGoogleIdentity: google.length > 0 })
    } else {
      passwordsMigrated += 1
    }

    let verifiedAt: string | null = null
    for (const identity of google) {
      const identityWhere = `auth.identities (id=${JSON.stringify(identity.id)})`
      const data = parseObject(identity.identity_data, identityWhere)
      if (!googleProvesEmail(emailNormalized, data)) continue
      const createdAt = timestamp(identity.created_at, `${identityWhere}.created_at`)
      if (createdAt !== null && (verifiedAt === null || createdAt < verifiedAt)) verifiedAt = createdAt
    }
    if (verifiedAt !== null) emailVerifiedByGoogle += 1

    const meta = parseObject(user.raw_user_meta_data, `${where}.raw_user_meta_data`)
    const name = [stringField(meta, 'full_name'), stringField(meta, 'name')].find((candidate) => candidate !== null && candidate.trim() !== '') ?? null

    const createdAt = timestamp(user.created_at, `${where}.created_at`)
    if (createdAt === null) throw new MigrationError(`${where}.created_at: missing.`)
    rows.push({
      id: user.id,
      email,
      email_normalized: emailNormalized,
      password_salt: 'reason' in password ? null : password.salt,
      password_verifier: 'reason' in password ? null : password.verifier,
      email_verified_at: verifiedAt,
      provider_name: name,
      created_at: createdAt,
      updated_at: timestamp(user.updated_at, `${where}.updated_at`) ?? createdAt,
      last_sign_in_at: timestamp(user.last_sign_in_at, `${where}.last_sign_in_at`),
    })

    for (const identity of google) {
      const identityWhere = `auth.identities (id=${JSON.stringify(identity.id)})`
      const data = parseObject(identity.identity_data, identityWhere)
      const sub = stringField(data, 'sub')
      const subject = identity.provider_id ?? sub
      if (!subject) throw new MigrationError(`${identityWhere}: no Google subject id (provider_id or identity_data.sub).`)
      if (sub !== null && identity.provider_id !== null && sub !== identity.provider_id) {
        throw new MigrationError(`${identityWhere}: provider_id and identity_data.sub disagree.`)
      }
      const identityCreated = timestamp(identity.created_at, `${identityWhere}.created_at`)
      identityRows.push({
        id: identityId(identity, subject),
        user_id: user.id,
        provider: 'google',
        provider_subject: subject,
        email: stringField(data, 'email'),
        created_at: identityCreated ?? createdAt,
        last_sign_in_at: timestamp(identity.last_sign_in_at, `${identityWhere}.last_sign_in_at`),
      })
    }
  }

  if (duplicates.length > 0) {
    throw new MigrationError(`Accounts share one address after normalization (user ids): ${duplicates.join(', ')}. Resolve this in Supabase before exporting.`)
  }
  const knownUsers = new Set(users.map((user) => user.id))
  const orphaned = identities.filter((identity) => !knownUsers.has(identity.user_id))
  if (orphaned.length > 0) throw new MigrationError(`${orphaned.length} identities belong to no account in auth.users.`)

  return {
    users: rows,
    identities: identityRows,
    unsupportedEmails,
    mustResetPassword,
    passwordsMigrated,
    emailVerifiedByGoogle,
    otherIdentities,
  }
}

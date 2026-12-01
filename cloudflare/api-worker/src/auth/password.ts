import { hmacSha256Hex, sha256Hex } from '../core/crypto'

/**
 * Password credentials.
 *
 * The expensive part of checking a password (bcrypt) runs in the browser, not
 * here, so a sign-in costs this Worker a single SHA-256:
 *
 *   1. The browser asks for the account's salt (`POST /auth/password/params`).
 *   2. It computes `key = bcrypt(password, salt)` and sends the key.
 *   3. The server compares `SHA-256(key)` with the stored verifier.
 *
 * What is stored is the salt and `SHA-256(key)`, never the key. A copy of the
 * database is therefore not enough to sign in (that needs the key, the
 * SHA-256 preimage), and guessing a password from it still costs one bcrypt
 * per guess, exactly as with a stored bcrypt hash.
 *
 * The key for a migrated account is its old bcrypt hash: Supabase Auth stored
 * `bcrypt(password, salt)` at cost 10, so the salt and verifier are derived
 * from that hash at import time and existing passwords keep working.
 *
 * Consequence: the server never sees the password, so the password rules
 * (length, character classes) are checked by the site, not by this API.
 */

/** The cost every new password uses. It is what Supabase Auth used. */
export const BCRYPT_COST = 10

const BCRYPT_KEY = /^\$2[aby]\$(\d{2})\$([./A-Za-z0-9]{22})([./A-Za-z0-9]{31})$/
const STANDARD_BASE64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
const BCRYPT_BASE64 = './ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789'

export interface PasswordCredential {
  /** What the browser needs to derive the key: `$2b$<cost>$<22 character salt>`. */
  salt: string
  /** SHA-256 (hex) of the key. */
  verifier: string
}

/**
 * Reads a key sent by the browser (or an imported bcrypt hash). Returns null
 * when it is not a well-formed bcrypt string. The `$2a$`/`$2y$` prefixes of
 * older hashes are the same algorithm and are stored as `$2b$`.
 */
export function credentialFromKey(key: unknown): PasswordCredential | null {
  if (typeof key !== 'string') return null
  const match = BCRYPT_KEY.exec(key)
  if (!match) return null
  const salt = `$2b$${match[1]}$${match[2]}`
  return { salt, verifier: sha256Hex(`${salt}${match[3]}`) }
}

/** The cost a credential was derived with. */
export function credentialCost(credential: PasswordCredential): number {
  return Number(credential.salt.slice(4, 6))
}

/**
 * The salt reported for an address that has no password here. It is derived
 * from the address with a secret key, so it is stable across requests and
 * indistinguishable from a real salt: asking for a salt does not reveal
 * whether an account exists.
 */
export function decoySalt(hashKey: string, normalizedEmail: string): string {
  // 16 bytes, the size of a bcrypt salt.
  const hex = hmacSha256Hex(hashKey, `password-salt:${normalizedEmail}`).slice(0, 32)
  let binary = ''
  for (let index = 0; index < hex.length; index += 2) binary += String.fromCharCode(Number.parseInt(hex.slice(index, index + 2), 16))
  // bcrypt's base64 is the standard bit layout with a different alphabet and no padding.
  const encoded = [...btoa(binary).replace(/=+$/, '')].map((character) => BCRYPT_BASE64[STANDARD_BASE64.indexOf(character)]).join('')
  return `$2b$${String(BCRYPT_COST).padStart(2, '0')}$${encoded}`
}

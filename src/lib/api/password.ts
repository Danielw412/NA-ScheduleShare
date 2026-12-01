/**
 * Password handling in the browser.
 *
 * The password itself never leaves this device. The browser turns it into a
 * key with bcrypt and sends only the key; the API stores a SHA-256 of the key
 * and compares that (see cloudflare/api-worker/src/auth/password.ts). Doing
 * the bcrypt work here is what lets the API run without CPU-heavy requests.
 *
 * Because the server never sees the password, the password rules below are
 * enforced here.
 */

/** The cost every new password uses. Accounts created before the move to this API also use it. */
const BCRYPT_COST = 10
/** A salt above this cost would freeze the page for seconds; no account has one. */
const MAX_BCRYPT_COST = 14
const MAX_PASSWORD_BYTES = 72
const SYMBOLS = '!@#$%^&*()_+-=[]{};\'\\:"|<>?,./`~'
const SALT_PATTERN = /^\$2[aby]\$(\d{2})\$[./A-Za-z0-9]{22}$/

function byteLength(value: string): number {
  return new TextEncoder().encode(value).length
}

/**
 * The password rules: at least 8 characters with a lowercase letter, an
 * uppercase letter, a digit, and a symbol. bcrypt ignores everything after
 * 72 bytes, so longer passwords are refused. Returns a message for the
 * student, or null when the password is acceptable.
 */
export function passwordPolicyViolation(password: string): string | null {
  if (password.length < 8) return 'Password should be at least 8 characters.'
  // Password hashing implementations disagree about a NUL character; none can be typed anyway.
  if (password.includes('\u0000')) return 'Password cannot contain that character.'
  if (byteLength(password) > MAX_PASSWORD_BYTES) return 'Password cannot be longer than 72 bytes.'
  const hasLower = /[a-z]/.test(password)
  const hasUpper = /[A-Z]/.test(password)
  const hasDigit = /[0-9]/.test(password)
  const hasSymbol = [...password].some((character) => SYMBOLS.includes(character))
  if (!hasLower || !hasUpper || !hasDigit || !hasSymbol) {
    return 'Password should contain at least one character of each: abcdefghijklmnopqrstuvwxyz, ABCDEFGHIJKLMNOPQRSTUVWXYZ, 0123456789, !@#$%^&*()_+-=[]{};\'\\:"|<>?,./`~.'
  }
  return null
}

/** bcrypt is loaded only when a password is actually used; Google sign-in never needs it. */
async function loadBcrypt() {
  return (await import('bcryptjs')).default
}

/**
 * The key for signing in: `bcrypt(password, salt)` with the salt the API
 * reported for the address. Returns null when the salt is not usable.
 */
export async function derivePasswordKey(password: string, salt: string): Promise<string | null> {
  const match = SALT_PATTERN.exec(salt)
  if (!match || Number(match[1]) > MAX_BCRYPT_COST) return null
  const bcrypt = await loadBcrypt()
  return bcrypt.hash(password, salt)
}

/** The key for a new password, derived with a fresh random salt. */
export async function createPasswordKey(password: string): Promise<string> {
  const bcrypt = await loadBcrypt()
  return bcrypt.hash(password, await bcrypt.genSalt(BCRYPT_COST))
}

import bcrypt from 'bcryptjs'
import { BCRYPT_COST, credentialFromKey, type PasswordCredential } from '../../src/auth/password'

/**
 * What the browser does with a password, for tests that call the backend
 * directly. (The site's own implementation is `src/lib/api/password.ts`;
 * `test/auth/auth.test.ts` checks that it agrees with the server.)
 */

/** The key the browser sends to sign in: `bcrypt(password, salt)`. */
export function passwordKey(password: string, salt: string): string {
  return bcrypt.hashSync(password, salt)
}

/** The credential stored when the browser sets a new password. */
export function newPassword(password: string): PasswordCredential {
  return verifierOf(bcrypt.hashSync(password, BCRYPT_COST))
}

/** The credential the server derives from a key (or from an imported bcrypt hash). */
export function verifierOf(key: string): PasswordCredential {
  const credential = credentialFromKey(key)
  if (!credential) throw new Error('not a bcrypt key')
  return credential
}

import { describe, expect, it } from 'vitest'
import { createPasswordKey, derivePasswordKey, passwordPolicyViolation } from './password'

const PASSWORD = 'Correct-Horse-9'

describe('password rules', () => {
  it('requires length and all four character classes, and refuses passwords bcrypt would truncate', () => {
    expect(passwordPolicyViolation(PASSWORD)).toBeNull()
    expect(passwordPolicyViolation('Sh0rt-a')).toMatch(/at least 8/)
    expect(passwordPolicyViolation('alllowercase-9')).toMatch(/at least one character of each/)
    expect(passwordPolicyViolation('NoDigitsHere-x')).toMatch(/at least one character of each/)
    expect(passwordPolicyViolation('NoSymbolsHere99')).toMatch(/at least one character of each/)
    expect(passwordPolicyViolation(`Aa1-${'x'.repeat(80)}`)).toMatch(/72 bytes/)
    expect(passwordPolicyViolation('Correct-Horse-9\u0000')).toMatch(/cannot contain/)
  })
})

describe('password keys', () => {
  it('derives the same key again from the same salt, and a different one for another password', async () => {
    const key = await createPasswordKey(PASSWORD)
    expect(key).toMatch(/^\$2b\$10\$[./A-Za-z0-9]{53}$/)
    const salt = key.slice(0, 29)
    expect(await derivePasswordKey(PASSWORD, salt)).toBe(key)
    expect(await derivePasswordKey('Wrong-Password-1', salt)).not.toBe(key)
    // The key does not contain the password.
    expect(key).not.toContain(PASSWORD)
  })

  it('uses a fresh salt for every new password', async () => {
    expect((await createPasswordKey(PASSWORD)).slice(0, 29)).not.toBe((await createPasswordKey(PASSWORD)).slice(0, 29))
  })

  it('matches published bcrypt reference vectors, so keys agree with hashes made before the move to this API', async () => {
    // `$2a$` hashes, the prefix the previous auth system stored. Only the prefix differs from `$2b$`.
    const vectors: [password: string, hash: string][] = [
      ['U*U', '$2a$05$CCCCCCCCCCCCCCCCCCCCC.E5YPO9kmyuRGyh0XouQYb4YMJKvyOeW'],
      ['', '$2a$06$DCq7YPn5Rq63x1Lad4cll.TV4S6ytwfsfvkgY8jIucDrjc8deX1s.'],
    ]
    for (const [password, hash] of vectors) {
      expect(await derivePasswordKey(password, hash.slice(0, 29))).toBe(hash)
      expect((await derivePasswordKey(password, `$2b$${hash.slice(4, 29)}`))?.slice(4)).toBe(hash.slice(4))
    }
  })

  it('refuses a salt it cannot use', async () => {
    expect(await derivePasswordKey(PASSWORD, '')).toBeNull()
    expect(await derivePasswordKey(PASSWORD, 'not-a-salt')).toBeNull()
    expect(await derivePasswordKey(PASSWORD, '$2b$31$abcdefghijklmnopqrstuu')).toBeNull()
  })
})

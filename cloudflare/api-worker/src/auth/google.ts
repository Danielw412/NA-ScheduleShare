import { toBase64Url } from '../core/crypto'
import type { GoogleProfile } from './store'

/**
 * Google sign-in: OpenID Connect authorization-code flow with PKCE, state and
 * nonce. Runs in the stateless Worker.
 */

const AUTHORIZE_URL = 'https://accounts.google.com/o/oauth2/v2/auth'
const TOKEN_URL = 'https://oauth2.googleapis.com/token'
const JWKS_URL = 'https://www.googleapis.com/oauth2/v3/certs'
const ISSUERS = new Set(['https://accounts.google.com', 'accounts.google.com'])
const GOOGLE_MAIL_DOMAINS = new Set(['gmail.com', 'googlemail.com'])

export interface GoogleConfig {
  clientId: string
  clientSecret: string
  /** `https://<api host>/auth/google/callback`, registered in the Google Cloud console. */
  redirectUri: string
}

export function randomUrlToken(bytes = 32): string {
  return toBase64Url(crypto.getRandomValues(new Uint8Array(bytes)))
}

/** The PKCE S256 challenge for a verifier. */
export async function s256Challenge(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))
  return toBase64Url(new Uint8Array(digest))
}

export async function googleAuthorizeUrl(config: GoogleConfig, input: { state: string; nonce: string; verifier: string }): Promise<string> {
  const url = new URL(AUTHORIZE_URL)
  url.searchParams.set('client_id', config.clientId)
  url.searchParams.set('redirect_uri', config.redirectUri)
  url.searchParams.set('response_type', 'code')
  url.searchParams.set('scope', 'openid email profile')
  url.searchParams.set('state', input.state)
  url.searchParams.set('nonce', input.nonce)
  url.searchParams.set('code_challenge', await s256Challenge(input.verifier))
  url.searchParams.set('code_challenge_method', 'S256')
  url.searchParams.set('prompt', 'select_account')
  return url.toString()
}

interface Jwk {
  kid: string
  kty: string
  alg?: string
  n: string
  e: string
}

let cachedKeys: { keys: Jwk[]; fetchedAt: number; expiresAt: number } | null = null

/** Google rotates its signing keys; a token signed with a new one must not wait for the cache to expire. */
const MIN_KEY_REFRESH_INTERVAL_MS = 60 * 1000
const DEFAULT_KEY_LIFETIME_MS = 60 * 60 * 1000
const MAX_KEY_LIFETIME_MS = 24 * 60 * 60 * 1000

function keyLifetimeMs(response: Response): number {
  const maxAge = /(?:^|,)\s*max-age=(\d+)/i.exec(response.headers.get('Cache-Control') ?? '')
  if (!maxAge) return DEFAULT_KEY_LIFETIME_MS
  return Math.min(Math.max(Number(maxAge[1]) * 1000, MIN_KEY_REFRESH_INTERVAL_MS), MAX_KEY_LIFETIME_MS)
}

async function fetchGoogleKeys(fetcher: typeof fetch, now: number): Promise<Jwk[]> {
  const response = await fetcher(JWKS_URL, { headers: { Accept: 'application/json' } })
  if (!response.ok) throw new GoogleSignInError('provider_unavailable')
  const body = await response.json() as { keys?: Jwk[] }
  const keys = Array.isArray(body.keys) ? body.keys : []
  cachedKeys = { keys, fetchedAt: now, expiresAt: now + keyLifetimeMs(response) }
  return keys
}

/**
 * The signing key with this id. The published keys are cached for as long as
 * Google says they may be; an id that is not among them triggers one refresh
 * (at most once a minute, so invented ids cannot make this fetch repeatedly).
 */
async function googleKey(kid: string, fetcher: typeof fetch, now: number): Promise<Jwk | undefined> {
  const matches = (keys: Jwk[]) => keys.find((key) => key.kid === kid && key.kty === 'RSA')
  if (cachedKeys && cachedKeys.expiresAt > now) {
    const cached = matches(cachedKeys.keys)
    if (cached || now - cachedKeys.fetchedAt < MIN_KEY_REFRESH_INTERVAL_MS) return cached
  }
  return matches(await fetchGoogleKeys(fetcher, now))
}

function base64UrlDecode(value: string): Uint8Array<ArrayBuffer> {
  const padded = value.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(value.length / 4) * 4, '=')
  const binary = atob(padded)
  const bytes = new Uint8Array(new ArrayBuffer(binary.length))
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index)
  return bytes
}

export class GoogleSignInError extends Error {
  constructor(readonly reason: 'provider_unavailable' | 'invalid_code' | 'invalid_token') {
    super(reason)
    this.name = 'GoogleSignInError'
  }
}

interface IdTokenClaims {
  iss?: string
  aud?: string
  sub?: string
  exp?: number
  nonce?: string
  email?: string
  email_verified?: boolean | string
  name?: string
  hd?: string
}

/** Verifies the ID token's RS256 signature against Google's published keys and its issuer, audience, expiry and nonce. */
async function verifyIdToken(idToken: string, config: GoogleConfig, nonce: string, fetcher: typeof fetch, now: number): Promise<IdTokenClaims> {
  const parts = idToken.split('.')
  if (parts.length !== 3) throw new GoogleSignInError('invalid_token')
  let header: { alg?: string; kid?: string }
  let claims: IdTokenClaims
  try {
    header = JSON.parse(new TextDecoder().decode(base64UrlDecode(parts[0]))) as { alg?: string; kid?: string }
    claims = JSON.parse(new TextDecoder().decode(base64UrlDecode(parts[1]))) as IdTokenClaims
  } catch {
    throw new GoogleSignInError('invalid_token')
  }
  if (header.alg !== 'RS256' || !header.kid) throw new GoogleSignInError('invalid_token')
  const jwk = await googleKey(header.kid, fetcher, now)
  if (!jwk) throw new GoogleSignInError('invalid_token')
  const key = await crypto.subtle.importKey(
    'jwk', { kty: 'RSA', n: jwk.n, e: jwk.e, alg: 'RS256', ext: true },
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify'],
  )
  const valid = await crypto.subtle.verify(
    'RSASSA-PKCS1-v1_5', key, base64UrlDecode(parts[2]), new TextEncoder().encode(`${parts[0]}.${parts[1]}`),
  )
  if (!valid) throw new GoogleSignInError('invalid_token')
  if (!claims.iss || !ISSUERS.has(claims.iss)) throw new GoogleSignInError('invalid_token')
  if (claims.aud !== config.clientId) throw new GoogleSignInError('invalid_token')
  if (typeof claims.exp !== 'number' || claims.exp * 1000 <= now) throw new GoogleSignInError('invalid_token')
  if (claims.nonce !== nonce) throw new GoogleSignInError('invalid_token')
  if (!claims.sub || !claims.email) throw new GoogleSignInError('invalid_token')
  return claims
}

/** Exchanges the authorization code and returns the verified Google profile. */
export async function fetchGoogleProfile(
  config: GoogleConfig,
  input: { code: string; verifier: string; nonce: string },
  fetcher: typeof fetch = fetch,
  now: number = Date.now(),
): Promise<GoogleProfile> {
  const response = await fetcher(TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code: input.code,
      client_id: config.clientId,
      client_secret: config.clientSecret,
      redirect_uri: config.redirectUri,
      code_verifier: input.verifier,
    }),
  })
  if (response.status >= 500) throw new GoogleSignInError('provider_unavailable')
  if (!response.ok) throw new GoogleSignInError('invalid_code')
  const body = await response.json() as { id_token?: string }
  if (!body.id_token) throw new GoogleSignInError('invalid_token')
  const claims = await verifyIdToken(body.id_token, config, input.nonce, fetcher, now)
  const email = String(claims.email)
  const domain = email.slice(email.lastIndexOf('@') + 1).toLowerCase()
  return {
    subject: String(claims.sub),
    email,
    emailVerified: claims.email_verified === true || claims.email_verified === 'true',
    // Google vouches for the mailbox only when it hosts it: consumer Gmail, or a Workspace domain (`hd`).
    authoritative: GOOGLE_MAIL_DOMAINS.has(domain) || (typeof claims.hd === 'string' && claims.hd.toLowerCase() === domain),
    name: typeof claims.name === 'string' && claims.name.trim() !== '' ? claims.name : null,
  }
}

/** Test hook. */
export function resetGoogleKeyCache(): void {
  cachedKeys = null
}

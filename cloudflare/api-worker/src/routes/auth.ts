import { AUTH_POLICY } from '../backend'
import { sha256Hex } from '../core/crypto'
import { allowedRedirect, backend, type AppEnv } from '../env'
import { asRecord, bearerToken, clientIp, failure, json, readJson } from '../http/respond'
import { EmailDeliveryError, sendRecoveryEmail } from '../auth/email'
import { fetchGoogleProfile, googleAuthorizeUrl, GoogleSignInError, randomUrlToken, s256Challenge, type GoogleConfig } from '../auth/google'
import { BCRYPT_COST, credentialCost, credentialFromKey, type PasswordCredential } from '../auth/password'
import type { IssuedSession } from '../auth/store'
import { isSupportedEmail } from '../auth/users'

/**
 * Authentication endpoints (`/auth/*`). They replace Supabase Auth.
 *
 *   POST /auth/password/params   { email }                      -> { salt }
 *   POST /auth/signup            { email, password_key }        -> session
 *   POST /auth/signin            { email, password_key }        -> session
 *   POST /auth/signout           (bearer)                       -> {}
 *   GET  /auth/user              (bearer)                       -> { user, recovery }
 *   POST /auth/recover           { email, redirect_to }         -> {}   (always the same answer)
 *   POST /auth/recover/verify    { token }                      -> session (password change only)
 *   POST /auth/password          (bearer, recovery) { password_key } -> session
 *   GET  /auth/google/start      ?redirect_to&code_challenge     -> redirect to Google
 *   GET  /auth/google/callback   ?code&state                     -> redirect to the site with #auth_code
 *   POST /auth/exchange          { code, code_verifier }         -> session
 *
 * A session is `{ access_token, expires_at, recovery, user: { id, email } }`.
 * Errors are `{ code, message }`.
 *
 * Passwords never reach this API. `password_key` is `bcrypt(password, salt)`
 * computed by the browser: with the salt from `/auth/password/params` to sign
 * in, with a fresh random salt to set a password. See `src/auth/password.ts`.
 */

const MAX_AUTH_BODY_BYTES = 8 * 1024
const OAUTH_COOKIE_PREFIX = 'ss_oauth_'
const CHALLENGE_PATTERN = /^[A-Za-z0-9_-]{43}$/

function sessionBody(session: IssuedSession) {
  return { access_token: session.token, expires_at: session.expires_at, recovery: session.recovery, user: session.user }
}

function emailFrom(body: Record<string, unknown>): string | null {
  const email = typeof body.email === 'string' ? body.email.trim() : ''
  return isSupportedEmail(email) ? email : null
}

/** The key for a new password: well-formed and derived at the standard cost. */
function newCredential(body: Record<string, unknown>): PasswordCredential | null {
  const credential = credentialFromKey(body.password_key)
  return credential && credentialCost(credential) === BCRYPT_COST ? credential : null
}

function unusableKey(request: Request, env: AppEnv): Response {
  return failure(request, env, 400, 'validation_failed', 'The password could not be processed. Reload the page and try again.')
}

function rateLimited(request: Request, env: AppEnv): Response {
  return failure(request, env, 429, 'over_request_rate_limit', 'Too many attempts. Please wait a few minutes and try again.')
}

function googleConfig(env: AppEnv, requestUrl: URL): GoogleConfig | null {
  if (!env.GOOGLE_CLIENT_ID || !env.GOOGLE_CLIENT_SECRET) return null
  const origin = env.API_ORIGIN?.trim() || requestUrl.origin
  return { clientId: env.GOOGLE_CLIENT_ID, clientSecret: env.GOOGLE_CLIENT_SECRET, redirectUri: `${origin.replace(/\/$/, '')}/auth/google/callback` }
}

function readCookie(request: Request, name: string): string | null {
  const header = request.headers.get('Cookie') ?? ''
  for (const part of header.split(';')) {
    const [key, ...rest] = part.trim().split('=')
    if (key === name) return rest.join('=') || null
  }
  return null
}

/**
 * Each sign-in attempt has its own cookie, named after its state, so two
 * tabs signing in at once do not overwrite or clear each other's.
 */
function oauthCookieName(state: string): string {
  return `${OAUTH_COOKIE_PREFIX}${sha256Hex(state).slice(0, 16)}`
}

function oauthCookie(name: string, value: string, maxAge: number, secure: boolean): string {
  return `${name}=${value}; Path=/auth/google; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure ? '; Secure' : ''}`
}

/** Sends the browser back to the site with the outcome in the URL fragment, which never reaches a server. */
function redirectToSite(target: string, fragment: Record<string, string>, cookie: string | null): Response {
  const url = new URL(target)
  url.hash = new URLSearchParams(fragment).toString()
  const headers: Record<string, string> = { Location: url.toString(), 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' }
  if (cookie) headers['Set-Cookie'] = cookie
  return new Response(null, { status: 302, headers })
}

async function signUp(request: Request, env: AppEnv): Promise<Response> {
  const body = asRecord(await readJson(request, MAX_AUTH_BODY_BYTES))
  const email = emailFrom(body)
  const password = newCredential(body)
  if (!email) return failure(request, env, 400, 'validation_failed', 'Enter a valid email address.')
  if (!password) return unusableKey(request, env)
  const result = await backend(env, 'signUp', { email, ip: clientIp(request), password })
  if (result.ok) return json(request, env, 200, sessionBody(result.session))
  if (result.reason === 'rate_limited') return rateLimited(request, env)
  return failure(request, env, 422, 'user_already_exists', 'User already registered')
}

async function passwordParams(request: Request, env: AppEnv): Promise<Response> {
  const body = asRecord(await readJson(request, MAX_AUTH_BODY_BYTES))
  const email = emailFrom(body)
  if (!email) return failure(request, env, 400, 'validation_failed', 'Enter a valid email address.')
  const params = await backend(env, 'passwordParams', { email, ip: clientIp(request) })
  if (params.limited) return rateLimited(request, env)
  return json(request, env, 200, { salt: params.salt })
}

async function signIn(request: Request, env: AppEnv): Promise<Response> {
  const body = asRecord(await readJson(request, MAX_AUTH_BODY_BYTES))
  const email = emailFrom(body)
  const credential = credentialFromKey(body.password_key)
  if (!email || !credential) return failure(request, env, 400, 'invalid_credentials', 'Invalid login credentials')
  const result = await backend(env, 'signInWithPassword', { email, ip: clientIp(request), verifier: credential.verifier })
  if (result.ok) return json(request, env, 200, sessionBody(result.session))
  if (result.reason === 'rate_limited') return rateLimited(request, env)
  return failure(request, env, 400, 'invalid_credentials', 'Invalid login credentials')
}

async function recover(request: Request, env: AppEnv, context: ExecutionContext): Promise<Response> {
  const body = asRecord(await readJson(request, MAX_AUTH_BODY_BYTES))
  const email = emailFrom(body)
  const redirectTo = allowedRedirect(env, typeof body.redirect_to === 'string' ? body.redirect_to : env.SITE_URL) ?? allowedRedirect(env, env.SITE_URL)
  if (!email) return failure(request, env, 400, 'validation_failed', 'Enter a valid email address.')
  if (!redirectTo) return failure(request, env, 500, 'configuration_error', 'Password reset is not configured.')
  const recovery = await backend(env, 'requestPasswordRecovery', { email, ip: clientIp(request) })
  if (recovery.token && recovery.email) {
    const link = new URL(redirectTo)
    link.hash = new URLSearchParams({ auth_recovery: recovery.token }).toString()
    // Sent after the response so timing does not reveal whether the address has an account.
    context.waitUntil(sendRecoveryEmail(env, { to: recovery.email, link: link.toString() }).catch((error: unknown) => {
      console.error(JSON.stringify({ event: 'recovery_email_failed', error_name: error instanceof Error ? error.name : 'UnknownError', error_code: error instanceof EmailDeliveryError ? error.code : null }))
    }))
  }
  return json(request, env, 200, {})
}

async function verifyRecovery(request: Request, env: AppEnv): Promise<Response> {
  const body = asRecord(await readJson(request, MAX_AUTH_BODY_BYTES))
  if (!await backend(env, 'reserve', 'token_ip', clientIp(request), AUTH_POLICY.limits.tokenPerIp)) return rateLimited(request, env)
  const session = await backend(env, 'redeemRecoveryToken', typeof body.token === 'string' ? body.token : null)
  if (!session) return failure(request, env, 400, 'otp_expired', 'This password reset link is invalid or has expired. Request a new one.')
  return json(request, env, 200, sessionBody(session))
}

async function setPassword(request: Request, env: AppEnv): Promise<Response> {
  const body = asRecord(await readJson(request, MAX_AUTH_BODY_BYTES))
  const password = newCredential(body)
  if (!password) return unusableKey(request, env)
  const result = await backend(env, 'setRecoveredPassword', bearerToken(request), password)
  if (result.ok) return json(request, env, 200, sessionBody(result.session))
  if (result.reason === 'session_invalid') return failure(request, env, 401, 'session_invalid', 'Your session has ended. Please sign in again.')
  return failure(request, env, 403, 'recovery_session_required', 'Use the link from a password reset email to change your password.')
}

async function googleStart(request: Request, env: AppEnv, url: URL): Promise<Response> {
  const redirectTo = allowedRedirect(env, url.searchParams.get('redirect_to'))
  const clientChallenge = url.searchParams.get('code_challenge') ?? ''
  if (!redirectTo || !CHALLENGE_PATTERN.test(clientChallenge)) {
    return failure(request, env, 400, 'validation_failed', 'The sign-in request is not valid.')
  }
  const config = googleConfig(env, url)
  const secure = url.protocol === 'https:'
  if (!config) return redirectToSite(redirectTo, { auth_error: 'provider_unavailable' }, null)
  if (!await backend(env, 'reserve', 'google_start_ip', clientIp(request), AUTH_POLICY.limits.googlePerIp)) {
    return redirectToSite(redirectTo, { auth_error: 'over_request_rate_limit' }, null)
  }
  const browserSecret = randomUrlToken()
  const nonce = randomUrlToken()
  const googleVerifier = randomUrlToken(48)
  const state = await backend(env, 'createOAuthState', {
    redirectTo, googleVerifier, nonce, clientChallenge, browserBinding: sha256Hex(browserSecret),
  })
  return new Response(null, {
    status: 302,
    headers: {
      Location: await googleAuthorizeUrl(config, { state, nonce, verifier: googleVerifier }),
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer',
      'Set-Cookie': oauthCookie(oauthCookieName(state), browserSecret, AUTH_POLICY.oauthStateSeconds, secure),
    },
  })
}

async function googleCallback(request: Request, env: AppEnv, url: URL): Promise<Response> {
  const secure = url.protocol === 'https:'
  const fallback = allowedRedirect(env, env.SITE_URL)
  const stateParameter = url.searchParams.get('state')
  const cookieName = stateParameter && stateParameter.length <= 200 ? oauthCookieName(stateParameter) : null
  const browserSecret = cookieName ? readCookie(request, cookieName) : null
  // Only this attempt's own cookie is ever cleared.
  const clearCookie = cookieName && browserSecret ? oauthCookie(cookieName, '', 0, secure) : null
  // The flow must finish in the browser that started it (the cookie), with a state we issued, once.
  // The state is only used up when the cookie matches, so a request without it cannot cancel the real one.
  const state = browserSecret ? await backend(env, 'consumeOAuthState', stateParameter, sha256Hex(browserSecret)) : null
  if (!state) {
    if (!fallback) return new Response('Sign-in could not be completed.', { status: 400, headers: { 'Cache-Control': 'no-store' } })
    return redirectToSite(fallback, { auth_error: 'invalid_state' }, clearCookie)
  }
  const target = allowedRedirect(env, state.redirectTo) ?? fallback
  if (!target) return new Response('Sign-in could not be completed.', { status: 400, headers: { 'Cache-Control': 'no-store' } })
  const code = url.searchParams.get('code')
  const config = googleConfig(env, url)
  if (!code || !config || url.searchParams.get('error')) {
    return redirectToSite(target, { auth_error: url.searchParams.get('error') === 'access_denied' ? 'access_denied' : 'provider_error' }, clearCookie)
  }
  try {
    const profile = await fetchGoogleProfile(config, { code, verifier: state.googleVerifier, nonce: state.nonce })
    const result = await backend(env, 'completeGoogleSignIn', profile, state.clientChallenge)
    if (!result.ok) return redirectToSite(target, { auth_error: result.reason }, clearCookie)
    return redirectToSite(target, { auth_code: result.exchangeCode }, clearCookie)
  } catch (error) {
    const reason = error instanceof GoogleSignInError ? error.reason : 'provider_error'
    if (!(error instanceof GoogleSignInError)) {
      console.error(JSON.stringify({ event: 'google_sign_in_failed', error_name: error instanceof Error ? error.name : 'UnknownError' }))
    }
    return redirectToSite(target, { auth_error: reason === 'provider_unavailable' ? 'provider_unavailable' : 'provider_error' }, clearCookie)
  }
}

async function exchange(request: Request, env: AppEnv): Promise<Response> {
  const body = asRecord(await readJson(request, MAX_AUTH_BODY_BYTES))
  const code = typeof body.code === 'string' ? body.code : null
  const verifier = typeof body.code_verifier === 'string' ? body.code_verifier : ''
  if (!await backend(env, 'reserve', 'google_exchange_ip', clientIp(request), AUTH_POLICY.limits.googlePerIp)) return rateLimited(request, env)
  if (!code || verifier.length < 43 || verifier.length > 128) return failure(request, env, 400, 'invalid_grant', 'This sign-in attempt is invalid or has expired. Please try again.')
  const session = await backend(env, 'redeemOAuthExchange', code, await s256Challenge(verifier))
  if (!session) return failure(request, env, 400, 'invalid_grant', 'This sign-in attempt is invalid or has expired. Please try again.')
  return json(request, env, 200, sessionBody(session))
}

export async function handleAuth(request: Request, env: AppEnv, url: URL, context: ExecutionContext): Promise<Response | null> {
  if (!url.pathname.startsWith('/auth/')) return null
  const route = `${request.method} ${url.pathname}`
  switch (route) {
    case 'POST /auth/password/params': return passwordParams(request, env)
    case 'POST /auth/signup': return signUp(request, env)
    case 'POST /auth/signin': return signIn(request, env)
    case 'POST /auth/signout':
      await backend(env, 'signOut', bearerToken(request))
      return json(request, env, 200, {})
    case 'GET /auth/user': {
      const session = await backend(env, 'session', bearerToken(request))
      if (!session) return failure(request, env, 401, 'session_invalid', 'Your session has ended. Please sign in again.')
      return json(request, env, 200, session)
    }
    case 'POST /auth/recover': return recover(request, env, context)
    case 'POST /auth/recover/verify': return verifyRecovery(request, env)
    case 'POST /auth/password': return setPassword(request, env)
    case 'GET /auth/google/start': return googleStart(request, env, url)
    case 'GET /auth/google/callback': return googleCallback(request, env, url)
    case 'POST /auth/exchange': return exchange(request, env)
    default: return failure(request, env, 404, 'not_found', 'No such endpoint.')
  }
}

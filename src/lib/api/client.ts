import { instrumentFetch } from '../observability/instrumentFetch'
import { createPasswordKey, derivePasswordKey, passwordPolicyViolation } from './password'

/**
 * The browser's connection to the NA ScheduleShare API (a Cloudflare Worker;
 * see cloudflare/api-worker/README.md). It owns the session and exposes:
 *
 *   api.rpc(name, args)            call a server function
 *   api.auth.*                     sign-up, sign-in, sign-out, password reset
 *   api.functions.invoke(name, …)  server routes that do more than one function call
 *   api.avatars.*                  profile pictures
 *
 * Every call resolves to `{ data, error }` and never rejects for an expected
 * failure, so call sites handle errors as values.
 *
 * Passwords are never sent to the API: see `./password.ts`.
 */

const baseUrl = import.meta.env.VITE_API_URL?.trim().replace(/\/$/, '') ?? ''

export const isApiConfigured = baseUrl !== ''
export const apiBaseUrl = baseUrl
export const demoModeEnabled = import.meta.env.DEV || import.meta.env.VITE_ENABLE_DEMO_MODE === 'true'

const SESSION_KEY = 'scheduleshare:session'
const OAUTH_VERIFIER_KEY = 'scheduleshare:oauth-verifier'

export interface ApiUser {
  id: string
  email: string | null
}

export interface ApiSession {
  access_token: string
  expires_at: string
  /** True while the session came from a password-reset link and may only set a new password. */
  recovery: boolean
  user: ApiUser
}

/** An error returned by the API. `code` is stable; `message` is safe to show. */
export class ApiError extends Error {
  readonly code: string
  readonly status: number
  readonly details: string | null
  readonly hint: string | null
  /** The parsed error body, for routes that return more than code and message. */
  readonly body: Record<string, unknown>

  constructor(status: number, body: Record<string, unknown>) {
    const message = typeof body.message === 'string' && body.message !== '' ? body.message : 'The request failed.'
    super(message)
    this.name = 'ApiError'
    this.status = status
    this.code = typeof body.code === 'string' ? body.code : typeof body.error === 'string' ? body.error : 'request_failed'
    this.details = typeof body.details === 'string' ? body.details : null
    this.hint = typeof body.hint === 'string' ? body.hint : null
    this.body = body
  }
}

export type ApiResult<T> = { data: T; error: null } | { data: null; error: ApiError }

export type AuthEvent = 'SIGNED_IN' | 'SIGNED_OUT' | 'PASSWORD_RECOVERY'
type AuthListener = (event: AuthEvent, session: ApiSession | null) => void

// ---------------------------------------------------------------- session store

function readStoredSession(): ApiSession | null {
  try {
    const raw = window.localStorage.getItem(SESSION_KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw) as Partial<ApiSession>
    if (typeof parsed.access_token !== 'string' || !parsed.user || typeof parsed.user.id !== 'string') return null
    // `expires_at` is when the session would end if it were never used again. The server extends it
    // with use, so it is not checked here: only the server knows whether a session has ended.
    return {
      access_token: parsed.access_token,
      expires_at: typeof parsed.expires_at === 'string' ? parsed.expires_at : '',
      recovery: parsed.recovery === true,
      user: { id: parsed.user.id, email: typeof parsed.user.email === 'string' ? parsed.user.email : null },
    }
  } catch {
    return null
  }
}

function writeStoredSession(session: ApiSession | null): void {
  try {
    if (session) window.localStorage.setItem(SESSION_KEY, JSON.stringify(session))
    else window.localStorage.removeItem(SESSION_KEY)
  } catch {
    // Storage can be unavailable (private mode, quota). The session then lasts for this page only.
  }
}

let currentSession: ApiSession | null = null
const listeners = new Set<AuthListener>()

function emit(event: AuthEvent): void {
  for (const listener of [...listeners]) listener(event, currentSession)
}

/** The event that describes the current session to listeners. */
function eventFor(session: ApiSession | null): AuthEvent {
  if (!session) return 'SIGNED_OUT'
  return session.recovery ? 'PASSWORD_RECOVERY' : 'SIGNED_IN'
}

function setSession(session: ApiSession | null, event: AuthEvent | null): void {
  currentSession = session
  writeStoredSession(session)
  if (event) emit(event)
}

// ---------------------------------------------------------------- transport

const instrumentedFetch = instrumentFetch((input, init) => fetch(input, init), /\/rpc\/report_app_issue$/)

interface RequestOptions {
  method?: string
  body?: unknown
  /** A raw body (FormData, Blob); sent as is, without a JSON content type. */
  rawBody?: BodyInit
  /** Send without the session token even when signed in. */
  anonymous?: boolean
  token?: string
  keepalive?: boolean
  signal?: AbortSignal
}

async function request<T>(path: string, options: RequestOptions = {}): Promise<ApiResult<T>> {
  const headers: Record<string, string> = {}
  const token = options.token ?? (options.anonymous ? null : currentSession?.access_token ?? null)
  if (token) headers.Authorization = `Bearer ${token}`
  let body: BodyInit | undefined
  if (options.rawBody !== undefined) {
    body = options.rawBody
  } else if (options.body !== undefined) {
    headers['Content-Type'] = 'application/json'
    body = JSON.stringify(options.body)
  }

  let response: Response
  try {
    response = await instrumentedFetch(`${baseUrl}${path}`, {
      method: options.method ?? (body === undefined ? 'GET' : 'POST'),
      headers,
      body,
      keepalive: options.keepalive,
      signal: options.signal,
    })
  } catch {
    if (options.signal?.aborted) return { data: null, error: new ApiError(0, { code: 'aborted', message: 'The request was cancelled.' }) }
    return { data: null, error: new ApiError(0, { code: 'network_error', message: 'Could not reach NA ScheduleShare. Check your connection and try again.' }) }
  }

  let parsed: unknown = null
  const text = await response.text().catch(() => '')
  if (text !== '') {
    try {
      parsed = JSON.parse(text)
    } catch {
      parsed = null
    }
  }
  if (response.ok) return { data: parsed as T, error: null }

  const errorBody = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {}
  const error = new ApiError(response.status, errorBody)
  // The server no longer knows this session (signed out elsewhere, expired, account removed).
  if (error.code === 'session_invalid' && token !== null) forgetEndedSession(token)
  return { data: null, error }
}

/**
 * Drops a session the server rejected. Another tab may have signed in again
 * since this request was sent; then storage already holds a newer session,
 * which is adopted instead of being wiped.
 */
function forgetEndedSession(endedToken: string): void {
  const stored = readStoredSession()
  if (stored && stored.access_token !== endedToken) {
    if (currentSession?.access_token !== stored.access_token) {
      currentSession = stored
      emit(eventFor(stored))
    }
    return
  }
  if (currentSession?.access_token === endedToken || stored?.access_token === endedToken) setSession(null, 'SIGNED_OUT')
}

// ---------------------------------------------------------------- sign-in redirects

function randomVerifier(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(48))
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

async function s256(verifier: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)))
  let binary = ''
  for (const byte of digest) binary += String.fromCharCode(byte)
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

interface RedirectResult {
  code?: string
  recovery?: string
  error?: string
}

/**
 * The API returns from Google sign-in and from password-reset emails with the
 * outcome in the URL fragment (`#auth_code=…`, `#auth_recovery=…`,
 * `#auth_error=…`), which is never sent to a server. This reads it once and
 * removes it from the address bar immediately, before the app's hash router
 * looks at the location.
 */
function takeRedirectResult(): RedirectResult | null {
  if (typeof window === 'undefined') return null
  const fragment = window.location.hash.replace(/^#/, '')
  if (!/^auth_(code|recovery|error)=/.test(fragment)) return null
  const params = new URLSearchParams(fragment)
  const result: RedirectResult = {
    code: params.get('auth_code') ?? undefined,
    recovery: params.get('auth_recovery') ?? undefined,
    error: params.get('auth_error') ?? undefined,
  }
  window.history.replaceState(window.history.state, '', `${window.location.pathname}${window.location.search}`)
  return result
}

let redirectError: string | null = null

async function completeRedirect(result: RedirectResult): Promise<void> {
  if (result.error) {
    redirectError = result.error
    return
  }
  if (result.recovery) {
    const { data, error } = await request<ApiSession>('/auth/recover/verify', { body: { token: result.recovery }, anonymous: true })
    if (error || !data) {
      redirectError = error?.code ?? 'otp_expired'
      return
    }
    setSession(data, 'PASSWORD_RECOVERY')
    return
  }
  if (result.code) {
    let verifier: string | null
    try {
      verifier = window.sessionStorage.getItem(OAUTH_VERIFIER_KEY)
      window.sessionStorage.removeItem(OAUTH_VERIFIER_KEY)
    } catch {
      verifier = null
    }
    if (!verifier) {
      redirectError = 'invalid_grant'
      return
    }
    const { data, error } = await request<ApiSession>('/auth/exchange', { body: { code: result.code, code_verifier: verifier }, anonymous: true })
    if (error || !data) {
      redirectError = error?.code ?? 'invalid_grant'
      return
    }
    setSession(data, 'SIGNED_IN')
  }
}

// ---------------------------------------------------------------- startup

let ready: Promise<void> = Promise.resolve()

if (isApiConfigured && typeof window !== 'undefined') {
  currentSession = readStoredSession()
  const redirect = takeRedirectResult()
  if (redirect) ready = completeRedirect(redirect)
  // Another tab signed in or out.
  window.addEventListener('storage', (event) => {
    if (event.key !== SESSION_KEY) return
    const next = readStoredSession()
    const changed = next?.access_token !== currentSession?.access_token
    currentSession = next
    // A reset-link session in another tab is a recovery here too, and a full sign-in ends recovery.
    if (changed) emit(eventFor(next))
  })
}

// ---------------------------------------------------------------- public API

function sessionFrom(result: ApiResult<ApiSession>, event: AuthEvent): ApiResult<ApiSession> {
  if (result.data) setSession(result.data, event)
  return result
}

function localFailure(status: number, code: string, message: string): { data: null; error: ApiError } {
  return { data: null, error: new ApiError(status, { code, message }) }
}

const INVALID_CREDENTIALS = 'Invalid login credentials'

/** The key for a new password, or the reason the password is not acceptable. */
async function newPasswordKey(password: string): Promise<{ key: string } | { data: null; error: ApiError }> {
  const violation = passwordPolicyViolation(password)
  if (violation) return localFailure(422, 'weak_password', violation)
  return { key: await createPasswordKey(password) }
}

const auth = {
  /**
   * The signed-in user, verified with the server, or null. Waits for a
   * pending sign-in redirect to finish first.
   */
  async getUser(): Promise<ApiResult<ApiUser | null>> {
    await ready
    if (!currentSession) return { data: null, error: null }
    const { data, error } = await request<{ user: ApiUser; recovery: boolean }>('/auth/user')
    if (error) return error.code === 'session_invalid' ? { data: null, error: null } : { data: null, error }
    return { data: data.user, error: null }
  },

  /** The current session without contacting the server. */
  getSession(): ApiSession | null {
    return currentSession
  },

  /** True when the page was opened from a password-reset link and the user must now choose a password. */
  async isPasswordRecovery(): Promise<boolean> {
    await ready
    return currentSession?.recovery === true
  },

  /** Subscribes to sign-in, sign-out and password-recovery events. Returns the unsubscribe function. */
  onAuthStateChange(listener: AuthListener): () => void {
    listeners.add(listener)
    return () => listeners.delete(listener)
  },

  /** The reason the last sign-in redirect failed (`access_denied`, `account_exists`, …), reported once. */
  takeRedirectError(): string | null {
    const error = redirectError
    redirectError = null
    return error
  },

  async signUp(email: string, password: string): Promise<ApiResult<ApiSession>> {
    const derived = await newPasswordKey(password)
    if ('error' in derived) return derived
    return sessionFrom(await request<ApiSession>('/auth/signup', { body: { email, password_key: derived.key }, anonymous: true }), 'SIGNED_IN')
  },

  async signInWithPassword(email: string, password: string): Promise<ApiResult<ApiSession>> {
    if (password === '') return localFailure(400, 'invalid_credentials', INVALID_CREDENTIALS)
    const params = await request<{ salt: string }>('/auth/password/params', { body: { email }, anonymous: true })
    if (params.error) {
      // A malformed address is reported the same way as a wrong password.
      return params.error.code === 'validation_failed' ? localFailure(400, 'invalid_credentials', INVALID_CREDENTIALS) : { data: null, error: params.error }
    }
    const key = await derivePasswordKey(password, typeof params.data?.salt === 'string' ? params.data.salt : '')
    if (!key) return localFailure(400, 'invalid_credentials', INVALID_CREDENTIALS)
    return sessionFrom(await request<ApiSession>('/auth/signin', { body: { email, password_key: key }, anonymous: true }), 'SIGNED_IN')
  },

  /** Leaves the page for Google. The browser returns to `redirectTo` with the result in the URL fragment. */
  async signInWithGoogle(redirectTo: string): Promise<void> {
    const verifier = randomVerifier()
    window.sessionStorage.setItem(OAUTH_VERIFIER_KEY, verifier)
    const url = new URL(`${baseUrl}/auth/google/start`)
    url.searchParams.set('redirect_to', redirectTo)
    url.searchParams.set('code_challenge', await s256(verifier))
    window.location.assign(url.toString())
  },

  /** Always resolves without error for a well-formed address, whether or not an account exists. */
  async requestPasswordReset(email: string, redirectTo: string): Promise<ApiResult<Record<string, never>>> {
    return request<Record<string, never>>('/auth/recover', { body: { email, redirect_to: redirectTo }, anonymous: true })
  },

  /** Sets the password from a recovery session. On success the user is fully signed in. */
  async updatePassword(password: string): Promise<ApiResult<ApiSession>> {
    const derived = await newPasswordKey(password)
    if ('error' in derived) return derived
    return sessionFrom(await request<ApiSession>('/auth/password', { body: { password_key: derived.key } }), 'SIGNED_IN')
  },

  /** Keep the session available for retry until the server confirms global sign-out. */
  async signOut(): Promise<ApiResult<null>> {
    const token = currentSession?.access_token
    if (!token) return { data: null, error: null }
    const { error } = await request('/auth/signout', { method: 'POST', token })
    if (error && error.code !== 'session_invalid') return { data: null, error }
    forgetEndedSession(token)
    return { data: null, error: null }
  },

  /** Forgets the session on this device without contacting the server (after the account was deleted). */
  clearLocalSession(): void {
    setSession(null, 'SIGNED_OUT')
  },
}

export interface RpcOptions {
  /** Send without the session token even when signed in. */
  anonymous?: boolean
  /** Let the request outlive the page (error reports sent while unloading). */
  keepalive?: boolean
  /** Cancels the request (a superseded search). Resolves with an `aborted` error. */
  signal?: AbortSignal
}

export const api = {
  /** Calls a server function. `args` are its named parameters (`p_…`). */
  rpc<T = unknown>(name: string, args: Record<string, unknown> = {}, options: RpcOptions = {}): Promise<ApiResult<T>> {
    return request<T>(`/rpc/${name}`, { body: args, anonymous: options.anonymous, keepalive: options.keepalive, signal: options.signal })
  },

  auth,

  functions: {
    /** Calls a server route under `/functions/`. `body` may be JSON or `FormData`. */
    invoke<T = unknown>(name: string, options: { body?: unknown } = {}): Promise<ApiResult<T>> {
      const isRaw = typeof FormData !== 'undefined' && options.body instanceof FormData
      return request<T>(`/functions/${name}`, isRaw ? { rawBody: options.body as FormData } : { body: options.body ?? {} })
    },
  },

  avatars: {
    /** The public URL of a user's profile picture. `revision` busts caches after a change. */
    publicUrl(userId: string, revision?: string | number): string {
      const url = `${baseUrl}/avatars/${encodeURIComponent(userId)}`
      return revision === undefined ? url : `${url}?v=${encodeURIComponent(String(revision))}`
    },
    upload(file: Blob): Promise<ApiResult<{ uploaded: boolean }>> {
      return request('/avatars/me', { method: 'PUT', rawBody: file })
    },
    remove(): Promise<ApiResult<{ removed: boolean }>> {
      return request('/avatars/me', { method: 'DELETE' })
    },
    /** Administrators only. */
    removeFor(userId: string): Promise<ApiResult<{ removed: boolean }>> {
      return request(`/avatars/${encodeURIComponent(userId)}`, { method: 'DELETE' })
    },
  },
}

export type Api = typeof api

/** The API client, or null when `VITE_API_URL` is not set (demo mode). */
export const apiClient: Api | null = isApiConfigured ? api : null

/** Test hook: resets module state between tests. */
export function resetApiClientForTests(session: ApiSession | null = null): void {
  currentSession = session
  redirectError = null
  ready = Promise.resolve()
  listeners.clear()
}

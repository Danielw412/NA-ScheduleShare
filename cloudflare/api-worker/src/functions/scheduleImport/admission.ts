import { allowedOrigins, backend, type AppEnv } from '../../env'
import { bearerToken, clientIp, json } from '../../http/respond'

/**
 * Admits a screenshot upload in the outer Worker, before a media object is
 * started or any of the upload is read. Returns the refusal, or null when
 * the media object may take the request.
 *
 *   signed-in  the session must belong to an active account; counted per
 *              account (`IMPORT_ACCOUNT_LIMITER`), so students sharing a
 *              school's address never block each other
 *   guest      counted per connecting address (`IMPORT_GUEST_LIMITER`),
 *              generously, since a school shares a handful of addresses
 *
 * These cap bursts only. The database still applies the configured
 * per-account and per-guest import quotas, and the media object checks the
 * origin and session again.
 */

const RETRY_AFTER_SECONDS = 60

function refuse(request: Request, env: AppEnv, status: number, error: string, message: string, headers: Record<string, string> = {}): Response {
  return json(request, env, status, { error, message }, { 'Cache-Control': 'no-store', ...headers })
}

function sessionExpired(request: Request, env: AppEnv): Response {
  return refuse(request, env, 401, 'session_expired', 'Your session has expired. Refresh the page and sign in again.')
}

function tooManyImports(request: Request, env: AppEnv): Response {
  return refuse(request, env, 429, 'rate_limit_exceeded', 'Too many schedule imports right now. Wait a minute and try again.', {
    'Retry-After': String(RETRY_AFTER_SECONDS),
  })
}

export async function admitScheduleImport(request: Request, env: AppEnv): Promise<Response | null> {
  const origin = request.headers.get('Origin')?.trim()
  if (origin && !allowedOrigins(env).includes(origin)) {
    return refuse(request, env, 403, 'origin_not_allowed', 'This origin is not allowed to use schedule importing.')
  }

  // No Authorization header at all is a signed-out visitor; a malformed one is a broken session.
  if ((request.headers.get('Authorization') ?? '') === '') {
    const outcome = await env.IMPORT_GUEST_LIMITER.limit({ key: clientIp(request) })
    return outcome.success ? null : tooManyImports(request, env)
  }

  const token = bearerToken(request)
  if (!token) return sessionExpired(request, env)
  // Null for an unknown, ended or password-reset-only session.
  const access = await backend(env, 'access', token)
  if (!access) return sessionExpired(request, env)
  if (!access.active) {
    return refuse(request, env, 403, 'account_inactive', 'Your account is not active, so schedule importing is unavailable.')
  }
  const outcome = await env.IMPORT_ACCOUNT_LIMITER.limit({ key: access.userId })
  return outcome.success ? null : tooManyImports(request, env)
}

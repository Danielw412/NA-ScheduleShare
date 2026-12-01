import { constantTimeEqual } from './core/crypto'
import { runScheduled } from './cron'
import { backend, type AppEnv } from './env'
import { sha256Hex } from './core/crypto'
import { bearerToken, clientIp, failure, json, preflight, RequestError } from './http/respond'
import { handleAuth } from './routes/auth'
import { handleAvatars } from './routes/avatars'
import { handleAdminImport } from './routes/adminImport'
import { handleRpc } from './routes/rpc'
import { handleFunctions } from './routes/functions'
import { handleShare } from './routes/share'
import { reportWorkerError } from './observability'
// Registers the five-minute newsletter-sync cron job.
import './functions/bellScheduleSync/scheduled'

export { ScheduleShareDatabase } from './do/database'
export { ScheduleMedia } from './do/media'

type RouteHandler = (request: Request, env: AppEnv, url: URL, context: ExecutionContext) => Promise<Response | null>

/** Tried in order; the first route that returns a response wins. */
const routes: RouteHandler[] = [
  handleRpc,
  handleAuth,
  (request, env, url) => handleAvatars(request, env, url),
  // Data replacement requires the separate maintenance key.
  (request, env, url) => handleAdminImport(request, env, url),
  (request, env, url) => handleShare(request, env, url),
  handleFunctions,
]

/** Route families for the request log. Paths can contain share tokens and are never logged. */
function routeCategory(pathname: string): string {
  const first = pathname.split('/')[1] ?? ''
  return ['rpc', 'auth', 'avatars', 'functions', 'share', 'health'].includes(first) ? first : 'other'
}

/**
 * Limits applied before anything reaches the single database object: a
 * generous one per connecting address (a school's students share a handful
 * of addresses, so it cannot be tight) and a tighter one per session token.
 * The token is only hashed here, not checked; an invented token just earns
 * its own bucket inside the per-address limit.
 */
async function withinRequestLimits(request: Request, env: AppEnv): Promise<boolean> {
  const address = await env.REQUEST_LIMITER.limit({ key: clientIp(request) })
  if (!address.success) return false
  const token = bearerToken(request)
  if (!token) return true
  return (await env.SESSION_LIMITER.limit({ key: sha256Hex(token).slice(0, 32) })).success
}

async function handle(request: Request, env: AppEnv, context: ExecutionContext): Promise<Response> {
  const url = new URL(request.url)
  if (request.method === 'OPTIONS') return preflight(request, env)
  if (url.pathname === '/health') return json(request, env, 200, { ok: true })

  const unavailable = () => failure(request, env, 503, 'maintenance', 'NA ScheduleShare is briefly down for maintenance. Please try again soon.', { 'Retry-After': '300' })
  if (url.pathname === '/health/cutover' && request.method === 'GET') {
    if (!await withinRequestLimits(request, env)) return failure(request, env, 429, 'over_request_rate_limit', 'Too many requests.')
    const receipt = await backend(env, 'dataImportReceipt')
    return json(request, env, receipt.ready ? 200 : 503, {
      ready: receipt.ready, opened: Boolean(receipt.opened), importRelease: receipt.release, release: env.APP_RELEASE ?? null,
    })
  }
  if (env.MAINTENANCE_MODE === 'on') {
    // Even an operator's ordinary application requests must respect the write freeze.
    const bypass = request.headers.get('X-Maintenance-Bypass')
    if (!url.pathname.startsWith('/admin/import/') || !(bypass && env.MAINTENANCE_KEY && constantTimeEqual(bypass, env.MAINTENANCE_KEY))) return unavailable()
  }

  if (!await withinRequestLimits(request, env)) {
    return failure(request, env, 429, 'over_request_rate_limit', 'Too many requests. Please slow down.', { 'Retry-After': '30' })
  }
  if (env.MAINTENANCE_MODE !== 'on' && env.REQUIRE_VERIFIED_IMPORT === 'on'
    && !await backend(env, 'dataImportCanServe', env.APP_RELEASE ?? null)) return unavailable()

  for (const route of routes) {
    const response = await route(request, env, url, context)
    if (response) return response
  }
  if (url.pathname === '/api/schedule-import') {
    return failure(request, env, 410, 'importer_retired', 'Reload ScheduleShare and sign in again to use the current screenshot importer.')
  }
  return failure(request, env, 404, 'not_found', 'No such endpoint.')
}

export default {
  async fetch(request: Request, env: AppEnv, context: ExecutionContext): Promise<Response> {
    const startedAt = Date.now()
    const route = routeCategory(new URL(request.url).pathname)
    const ray = request.headers.get('CF-Ray')
    const requestId = ray && /^[a-z0-9-]{1,100}$/i.test(ray) ? ray : crypto.randomUUID()
    try {
      const response = await handle(request, env, context)
      console.log(JSON.stringify({ event: 'request_completed', request_id: requestId, route, method: request.method, status: response.status, duration_ms: Date.now() - startedAt }))
      return response
    } catch (error) {
      if (error instanceof RequestError) return failure(request, env, error.status, error.code, error.message)
      console.error(JSON.stringify({
        event: 'request_failed', request_id: requestId, route, method: request.method,
        error_name: error instanceof Error ? error.name : 'UnknownError', duration_ms: Date.now() - startedAt,
      }))
      // Recorded as a `worker` issue after the response; carries the route family, never the path.
      reportWorkerError(env, context, error, requestId, route)
      return failure(request, env, 500, 'internal_error', 'The request failed unexpectedly.')
    }
  },

  async scheduled(controller: ScheduledController, env: AppEnv, context: ExecutionContext): Promise<void> {
    context.waitUntil(runScheduled(controller.cron, env))
  },
} satisfies ExportedHandler<AppEnv>

import type { AppEnv } from '../env'
import { BELL_SCHEDULE_SYNC_FUNCTION, bellScheduleSyncRequest } from '../functions/bellScheduleSync'
import { DELETE_ACCOUNT_FUNCTION, deleteAccountRequest } from '../functions/deleteAccount'
import { SCHEDULE_IMPORT_FUNCTION, SCHEDULE_IMPORT_UNAVAILABLE } from '../functions/scheduleImport'
import { admitScheduleImport } from '../functions/scheduleImport/admission'
import { SITE_RESET_FUNCTION, SITE_RESET_PREVIEW_FUNCTION, siteResetPreviewRequest, siteResetRequest } from '../functions/siteReset'
import { bearerToken, json, readJson, RequestError } from '../http/respond'
import { backendIssueReporter, observeHandler, releaseOf, type FunctionLogger } from '../observability'

/**
 * `POST /functions/<name>`: the former Supabase Edge Functions, now running
 * in the Worker. Each entry is wrapped with request logging and crash
 * reporting (`observeHandler`); a crash answers with the function's own
 * `unavailable` body and becomes an `edge_function` issue, as before.
 * Error bodies keep the Edge Function shape `{ error, message }`.
 *
 * To add a function, add an entry to `FUNCTIONS`.
 */

export interface FunctionDefinition {
  /** Request methods the function accepts; anything else is answered with 405. */
  methods: readonly string[]
  handle: (request: Request, env: AppEnv, logger: FunctionLogger) => Promise<Response>
  /** The `{ error, message }` answered with status 503 when the function crashes. */
  unavailable: { error: string; message: string }
}

/** Small JSON control bodies (`{ confirmation }`, `{ preview }`). */
const CONTROL_BODY_BYTES = 16 * 1024

/**
 * Reads a JSON body the way the Edge Functions did: a body that is not valid
 * JSON is reported as `invalidJson` for the function to handle (each original
 * had its own rule) instead of failing the request. Oversized and non-JSON
 * bodies are still refused by `readJson`.
 */
async function readControlBody(request: Request): Promise<{ body: unknown; invalidJson: boolean }> {
  try {
    return { body: await readJson(request, CONTROL_BODY_BYTES), invalidJson: false }
  } catch (error) {
    if (error instanceof RequestError && error.code === 'invalid_json') return { body: undefined, invalidJson: true }
    throw error
  }
}

export const FUNCTIONS: Record<string, FunctionDefinition> = {
  [SCHEDULE_IMPORT_FUNCTION]: {
    methods: ['POST'],
    unavailable: SCHEDULE_IMPORT_UNAVAILABLE,
    // Admission (origin, active session, burst limits) runs here so a refused upload never starts a media object.
    handle: async (request, env) => {
      if (env.SCREENSHOT_IMPORT_ENABLED !== 'on' || !env.GEMINI_API_KEY) {
        return json(request, env, 503, { error: 'schedule_import_unavailable', message: 'Screenshot import is temporarily unavailable. You can enter classes manually.' })
      }
      return await admitScheduleImport(request, env) ?? env.MEDIA.get(env.MEDIA.newUniqueId()).fetch(request)
    },
  },
  [BELL_SCHEDULE_SYNC_FUNCTION]: {
    methods: ['POST'],
    unavailable: { error: 'bell_schedule_sync_unavailable', message: 'Bell-schedule detection is not configured yet.' },
    handle: async (request, env) => {
      // The original read the body with `request.json().catch(() => ({}))`.
      const { body } = await readControlBody(request)
      const result = await bellScheduleSyncRequest(env, bearerToken(request), body)
      return json(request, env, result.status, result.body)
    },
  },
  [DELETE_ACCOUNT_FUNCTION]: {
    methods: ['POST'],
    unavailable: { error: 'account_deletion_unavailable', message: 'Account deletion is temporarily unavailable.' },
    handle: async (request, env, logger) => {
      const token = bearerToken(request)
      // A missing session is refused before the body is read, as before.
      const { body, invalidJson } = token ? await readControlBody(request) : { body: undefined, invalidJson: false }
      const result = await deleteAccountRequest(env, { token, body, invalidJson }, logger)
      return json(request, env, result.status, result.body)
    },
  },
  [SITE_RESET_FUNCTION]: {
    methods: ['POST'],
    unavailable: { error: 'site_reset_unavailable', message: 'Website reset is temporarily unavailable.' },
    handle: async (request, env, logger) => {
      const token = bearerToken(request)
      const { body } = token ? await readControlBody(request) : { body: undefined }
      const result = await siteResetRequest(env, { token, body }, logger)
      return json(request, env, result.status, result.body)
    },
  },
  // `super_admin_get_site_reset_preview` with the profile-picture count taken from R2.
  [SITE_RESET_PREVIEW_FUNCTION]: {
    methods: ['POST'],
    unavailable: { error: 'site_reset_preview_unavailable', message: 'The reset preview is temporarily unavailable.' },
    handle: async (request, env, logger) => {
      const result = await siteResetPreviewRequest(env, bearerToken(request), logger)
      return json(request, env, result.status, result.body)
    },
  },
}

const FUNCTION_PATH = /^\/functions\/([a-z][a-z0-9-]{0,62})$/

export async function handleFunctions(request: Request, env: AppEnv, url: URL, context: ExecutionContext): Promise<Response | null> {
  const match = FUNCTION_PATH.exec(url.pathname)
  if (!match) return null
  const definition = Object.hasOwn(FUNCTIONS, match[1]) ? FUNCTIONS[match[1]] : undefined
  if (!definition) return json(request, env, 404, { error: 'function_not_found', message: 'No such function.' })
  if (!definition.methods.includes(request.method)) {
    return json(request, env, 405, { error: 'method_not_allowed', message: `Use ${definition.methods.join(' or ')} for this function.` }, { Allow: definition.methods.join(', ') })
  }
  const observed = observeHandler(async (observedRequest, logger) => {
    try {
      return await definition.handle(observedRequest, env, logger)
    } catch (error) {
      // An oversized or malformed body is the caller's mistake, not a crash.
      if (error instanceof RequestError) return json(request, env, error.status, { error: error.code, message: error.message })
      throw error
    }
  }, {
    functionName: match[1],
    unavailable: () => json(request, env, 503, definition.unavailable),
    reportIssue: backendIssueReporter(env, 'edge_function'),
    release: releaseOf(env),
  })
  return observed(request, context)
}

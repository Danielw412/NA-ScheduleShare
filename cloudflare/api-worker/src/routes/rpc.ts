import { constantTimeEqual } from '../core/crypto'
import { ApiError, errorBody, httpStatusFor } from '../core/errors'
import { assertStorableJson, canonicalUuid, isUuid } from '../core/values'
import { backend, type AppEnv } from '../env'
import { asRecord, bearerToken, failure, json, readJson } from '../http/respond'
import { reportWorkerError } from '../observability'
import { deleteAccountPictures } from './avatars'

const RPC_PATH = /^\/rpc\/([a-z][a-z0-9_]{0,62})$/
/** The largest legitimate request is an imported schedule; this leaves ample room. */
const MAX_RPC_BODY_BYTES = 256 * 1024

/** True when the request carries the server-side key (the Schedule Engine laptop worker). */
export function hasServiceKey(request: Request, env: AppEnv): boolean {
  const presented = request.headers.get('X-Service-Key')
  return Boolean(presented && env.SERVICE_API_KEY && constantTimeEqual(presented, env.SERVICE_API_KEY))
}

/**
 * `POST /rpc/<name>`: the function API. The body is the JSON object of
 * parameters; the response is the function's JSON result, or
 * `{ code, message, details, hint }` with a 4xx status.
 */
export async function handleRpc(request: Request, env: AppEnv, url: URL, context: ExecutionContext): Promise<Response | null> {
  const match = RPC_PATH.exec(url.pathname)
  if (!match) return null
  if (request.method !== 'POST') return failure(request, env, 405, 'method_not_allowed', 'Use POST to call a function.', { Allow: 'POST' })
  const args = await readJson(request, MAX_RPC_BODY_BYTES)
  try {
    assertStorableJson(args)
  } catch (error) {
    if (error instanceof ApiError) return json(request, env, 400, errorBody(error))
    throw error
  }
  const result = await backend(env, 'callRpc', {
    token: bearerToken(request),
    service: hasServiceKey(request, env),
    name: match[1],
    args: args === undefined ? {} : args,
  })
  if (result.ok) {
    const userId = asRecord(args).p_user_id
    if (match[1] === 'admin_delete_user' && isUuid(userId)) {
      try {
        await deleteAccountPictures(env, canonicalUuid(userId))
      } catch {
        // The account deletion committed. Reads already check that the owner still exists.
        reportWorkerError(env, context, new Error('Deleted account avatar cleanup failed.'), crypto.randomUUID(), 'avatars')
      }
    }
    return json(request, env, 200, result.value)
  }
  const status = result.error.code === 'session_invalid' ? 401
    : result.error.code === 'recovery_session' ? 403
    : httpStatusFor(result.error.code, result.authenticated)
  return json(request, env, status, result.error)
}

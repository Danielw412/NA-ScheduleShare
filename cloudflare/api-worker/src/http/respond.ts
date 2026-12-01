import { allowedOrigins, type AppEnv } from '../env'

/** Helpers shared by every HTTP route. */

const SECURITY_HEADERS: Record<string, string> = {
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
}

/**
 * CORS headers for a request. Only configured site origins receive them; the
 * API authenticates with a bearer token, so credentials are never allowed.
 */
export function corsHeaders(request: Request, env: AppEnv): Record<string, string> {
  const origin = request.headers.get('Origin')
  const headers: Record<string, string> = { Vary: 'Origin' }
  if (origin && allowedOrigins(env).includes(origin)) {
    headers['Access-Control-Allow-Origin'] = origin
    headers['Access-Control-Allow-Methods'] = 'GET, POST, PUT, DELETE, OPTIONS'
    headers['Access-Control-Allow-Headers'] = 'authorization, content-type'
    headers['Access-Control-Max-Age'] = '86400'
  }
  return headers
}

export function preflight(request: Request, env: AppEnv): Response {
  return new Response(null, { status: 204, headers: corsHeaders(request, env) })
}

export function json(request: Request, env: AppEnv, status: number, body: unknown, extraHeaders: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body ?? null), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', ...SECURITY_HEADERS, ...corsHeaders(request, env), ...extraHeaders },
  })
}

/** An error response in the shape every client error handler reads: `{ code, message }`. */
export function failure(request: Request, env: AppEnv, status: number, code: string, message: string, extraHeaders: Record<string, string> = {}): Response {
  return json(request, env, status, { code, message, details: null, hint: null }, extraHeaders)
}

export class RequestError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message)
    this.name = 'RequestError'
  }
}

/** Enforce the limit on the bytes actually read, including requests without a Content-Length. */
export function boundedBody(request: Request, maxBytes: number): Response {
  const tooLarge = () => new RequestError(413, 'payload_too_large', 'The request is too large.')
  if (Number(request.headers.get('Content-Length')) > maxBytes) throw tooLarge()
  const reader = request.body?.getReader()
  if (!reader) return new Response(null, { headers: request.headers })
  let received = 0
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      const { value, done } = await reader.read()
      if (done) return controller.close()
      received += value.byteLength
      if (received > maxBytes) {
        controller.error(tooLarge())
        await reader.cancel()
        return
      }
      controller.enqueue(value)
    },
    cancel: (reason) => reader.cancel(reason),
  })
  return new Response(body, { headers: request.headers })
}

/**
 * Reads a JSON body of bounded size. An empty body is `undefined`.
 *
 * The body must be declared as JSON. A page on another site can make a
 * visitor's browser send a "simple" POST (text/plain or a form) without
 * asking permission first; requiring `application/json` forces a CORS
 * preflight, which only the configured site origins pass.
 */
export async function readJson(request: Request, maxBytes: number): Promise<unknown> {
  const contentType = (request.headers.get('Content-Type') ?? '').split(';')[0].trim().toLowerCase()
  if (request.body && contentType !== 'application/json') {
    throw new RequestError(415, 'unsupported_media_type', 'Send the request body as application/json.')
  }
  const declared = Number(request.headers.get('Content-Length') ?? '0')
  if (Number.isFinite(declared) && declared > maxBytes) throw new RequestError(413, 'payload_too_large', 'The request is too large.')
  const reader = request.body?.getReader()
  if (!reader) return undefined
  const chunks: Uint8Array[] = []
  let received = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    received += value.byteLength
    if (received > maxBytes) {
      await reader.cancel()
      throw new RequestError(413, 'payload_too_large', 'The request is too large.')
    }
    chunks.push(value)
  }
  if (received === 0) return undefined
  const bytes = new Uint8Array(received)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes))
  } catch {
    throw new RequestError(400, 'invalid_json', 'The request body is not valid JSON.')
  }
}

export function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
}

/** The session token from `Authorization: Bearer ...`, or null. */
export function bearerToken(request: Request): string | null {
  const header = request.headers.get('Authorization') ?? ''
  if (!/^bearer\s+/i.test(header)) return null
  const token = header.replace(/^bearer\s+/i, '').trim()
  return token.length > 0 && token.length <= 200 ? token : null
}

/**
 * The connecting address, used only as a rate-limit key. Cloudflare sets
 * `CF-Connecting-IP` on every request that reaches a Worker and a client
 * cannot override it. An IPv6 address is reduced to its /64 network, because
 * one subscriber controls that whole range and could otherwise use a fresh
 * address for every request.
 */
export function clientIp(request: Request): string {
  const address = request.headers.get('CF-Connecting-IP')?.trim().toLowerCase() ?? ''
  if (address === '' || address.length > 45) return 'unknown'
  if (!address.includes(':')) return address
  const [head, tail = ''] = address.split('::')
  const leading = head === '' ? [] : head.split(':')
  const trailing = tail === '' ? [] : tail.split(':')
  const groups = address.includes('::')
    ? [...leading, ...Array.from({ length: Math.max(0, 8 - leading.length - trailing.length) }, () => '0'), ...trailing]
    : leading
  return `${groups.slice(0, 4).map((group) => group.replace(/^0+(?=.)/, '')).join(':')}::/64`
}

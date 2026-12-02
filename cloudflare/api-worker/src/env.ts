import type { Backend } from './backend'

// Wrangler generates the binding types and literal configuration values. CLI overrides
// and local development can supply other strings for the same configuration keys.
type ConfiguredEnv = {
  [K in keyof Cloudflare.Env]: Cloudflare.Env[K] extends string ? string : Cloudflare.Env[K]
}

export type AppEnv = ConfiguredEnv & { APP_RELEASE?: string; GEMINI_API_KEY?: string }

type BackendMethods = {
  [K in keyof Backend]: Backend[K] extends (...args: never[]) => unknown ? K : never
}[keyof Backend]

/**
 * Calls one backend operation on the database Durable Object. There is a
 * single instance: the whole school's data is one small SQLite database, and
 * one writer is what makes every operation a serializable transaction.
 */
export async function backend<K extends BackendMethods>(
  env: AppEnv,
  method: K,
  ...args: Parameters<Backend[K]>
): Promise<ReturnType<Backend[K]>> {
  const stub = env.DATABASE.get(env.DATABASE.idFromName('primary'), { locationHint: 'enam' })
  return await stub.invoke(method, args as unknown[]) as ReturnType<Backend[K]>
}

function list(value: string | undefined): string[] {
  return (value ?? '').split(',').map((item) => item.trim()).filter((item) => item.length > 0)
}

export function allowedOrigins(env: AppEnv): string[] {
  return list(env.ALLOWED_ORIGINS)
}

/**
 * Returns the redirect target if it is on the allowlist, otherwise null. A
 * target must be exactly one of the configured URLs (same origin and path)
 * with no credentials, query or fragment: sign-in results and reset tokens
 * are appended to it, so it must be a page of the site that expects them.
 */
export function allowedRedirect(env: AppEnv, candidate: string | null): string | null {
  if (!candidate || candidate.length > 500) return null
  let url: URL
  try {
    url = new URL(candidate)
  } catch {
    return null
  }
  if (url.username || url.password || url.hash || url.search) return null
  for (const prefix of list(env.ALLOWED_REDIRECTS)) {
    let allowed: URL
    try {
      allowed = new URL(prefix)
    } catch {
      continue
    }
    if (url.origin === allowed.origin && url.pathname === allowed.pathname) return url.toString()
  }
  return null
}

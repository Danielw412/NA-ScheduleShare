import { Backend } from '../../src/backend'
import { scheduleImportRequest } from '../../src/functions/scheduleImport'
import { createFunctionLogger } from '../../src/observability'
import { newPassword } from '../support/passwords'
import { applyMigrations } from '../../src/db/migrate'
import { migrations } from '../../src/db/migrations'
import type { AppEnv } from '../../src/env'
import { openNodeDb, type NodeDb } from '../support/nodeDb'

/**
 * A Worker environment whose `DATABASE` binding dispatches to a real
 * `Backend` on an in-memory database, so Worker routes and cron jobs run
 * against the real functions without workerd.
 */
export interface WorkerHarness {
  db: NodeDb
  backend: Backend
  env: AppEnv
  /** The fake `AVATARS` bucket bound in `env`. */
  bucket: FakeBucket
  /** Every backend method the Worker invoked, in order. */
  calls: { method: string; args: unknown[] }[]
  /** Makes the next invocations of `method` throw. */
  failMethod(method: string | null): void
  /** A signed-up account's session token; `admin` also grants the administrator role. */
  user(email: string, options?: { admin?: boolean }): { token: string; userId: string }
  /** The fake screenshot-import rate limiters bound in `env`. */
  importLimiters: { account: FakeLimiter; guest: FakeLimiter }
  /** How many media objects the Worker started. */
  mediaStarts(): number
}

/** A stand-in for a rate-limit binding: records each key and refuses while `refusing` is set. */
export interface FakeLimiter {
  binding: RateLimit
  keys: string[]
  refusing: boolean
}

export function createFakeLimiter(): FakeLimiter {
  const fake: FakeLimiter = {
    keys: [],
    refusing: false,
    binding: {
      limit: async ({ key }: RateLimitOptions) => {
        fake.keys.push(key)
        return { success: !fake.refusing }
      },
    } as RateLimit,
  }
  return fake
}

export function createWorkerHarness(overrides: Partial<AppEnv> = {}): WorkerHarness {
  const db = openNodeDb()
  applyMigrations(db, migrations)
  const backend = new Backend(db, { hashKey: 'test-hash-key' })
  const calls: { method: string; args: unknown[] }[] = []
  const bucket = createFakeBucket()
  let failing: string | null = null
  let mediaStarts = 0
  const importLimiters = { account: createFakeLimiter(), guest: createFakeLimiter() }
  const stub = {
    invoke: async (method: string, args: unknown[]) => {
      calls.push({ method, args })
      if (method === failing) throw new TypeError(`Durable Object call ${method} failed`)
      const fn = (backend as unknown as Record<string, (...values: unknown[]) => unknown>)[method]
      // Results cross the Durable Object boundary by structured clone.
      return structuredClone(fn.apply(backend, args))
    },
  }
  const env = {
    DATABASE: { idFromName: () => 'primary', get: () => stub },
    MEDIA: { newUniqueId: () => 'test-media', get: () => (mediaStarts += 1, {
      fetch: (request: Request) => scheduleImportRequest(request, env, createFunctionLogger('schedule-import', 'test-media')),
    }) },
    AVATARS: bucket.bucket,
    IMPORT_ACCOUNT_LIMITER: importLimiters.account.binding,
    IMPORT_GUEST_LIMITER: importLimiters.guest.binding,
    SITE_URL: 'https://app.example/',
    ALLOWED_ORIGINS: 'https://app.example',
    ALLOWED_REDIRECTS: 'https://app.example/',
    API_ORIGIN: 'https://api.example',
    EMAIL_FROM_ADDRESS: 'no-reply@example.com',
    EMAIL_FROM_NAME: 'Test',
    MAINTENANCE_MODE: 'off',
    APP_RELEASE: 'test-release',
    GEMINI_API_KEY: 'gemini-key',
    SCREENSHOT_IMPORT_ENABLED: 'on',
    ...overrides,
  } as unknown as AppEnv
  return {
    db,
    backend,
    env,
    bucket,
    calls,
    failMethod: (method) => { failing = method },
    importLimiters,
    mediaStarts: () => mediaStarts,
    user(email, options = {}) {
      const result = backend.signUp({ email, ip: '203.0.113.7', password: newPassword('Correct-Horse-9') })
      if (!result.ok) throw new Error(`sign-up failed: ${result.reason}`)
      if (options.admin) {
        db.run('UPDATE auth_users SET email_verified_at = created_at WHERE id = ?', result.session.user.id)
        db.run(`INSERT INTO user_roles (user_id, role) VALUES (?, 'administrator')`, result.session.user.id)
      }
      return { token: result.session.token, userId: result.session.user.id }
    },
  }
}

export type BucketOperation = 'get' | 'put' | 'delete' | 'list'

/** An in-memory stand-in for the `AVATARS` R2 bucket, with failure injection and an operation log. */
export interface FakeBucket {
  bucket: R2Bucket
  objects: Map<string, { bytes: Uint8Array; uploaded: Date }>
  /** Every operation as `<operation> <key or prefix>`, in order. */
  operations: string[]
  /** Operations that throw until removed. */
  failing: Set<BucketOperation>
  /** Adds an object with a chosen upload time. */
  seed(key: string, uploaded?: Date, bytes?: Uint8Array): void
}

export function createFakeBucket(): FakeBucket {
  const objects = new Map<string, { bytes: Uint8Array; uploaded: Date; customMetadata?: Record<string, string> }>()
  const operations: string[] = []
  const failing = new Set<BucketOperation>()
  const check = (operation: BucketOperation, subject: string) => {
    operations.push(`${operation} ${subject}`)
    if (failing.has(operation)) throw new Error(`R2 ${operation} failed`)
  }
  const fake = {
    async get(key: string) {
      check('get', key)
      const object = objects.get(key)
      if (!object) return null
      return { key, uploaded: object.uploaded, body: new Response(object.bytes.slice()).body, httpEtag: '"fake"', httpMetadata: {} }
    },
    async put(key: string, value: ArrayBuffer | ArrayBufferView, options?: R2PutOptions) {
      check('put', key)
      if (options?.onlyIf && 'etagDoesNotMatch' in options.onlyIf && options.onlyIf.etagDoesNotMatch === '*' && objects.has(key)) return null
      const bytes = value instanceof ArrayBuffer ? new Uint8Array(value.slice(0)) : new Uint8Array(value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength))
      objects.set(key, { bytes, uploaded: new Date(), customMetadata: options?.customMetadata })
      return { key }
    },
    async delete(keys: string | string[]) {
      const list = Array.isArray(keys) ? keys : [keys]
      check('delete', list.join(','))
      for (const key of list) objects.delete(key)
    },
    async list(options: { prefix?: string; cursor?: string; limit?: number } = {}) {
      const prefix = options.prefix ?? ''
      check('list', prefix)
      const keys = [...objects.keys()].filter((key) => key.startsWith(prefix)).sort()
      const start = options.cursor ? Number(options.cursor) : 0
      const limit = Math.min(options.limit ?? 1000, 1000)
      const page = keys.slice(start, start + limit)
      const truncated = start + limit < keys.length
      return {
        objects: page.map((key) => {
          const object = objects.get(key)!
          return { key, uploaded: object.uploaded, size: object.bytes.byteLength, customMetadata: object.customMetadata }
        }),
        delimitedPrefixes: [],
        truncated,
        ...(truncated ? { cursor: String(start + limit) } : {}),
      }
    },
  }
  return {
    bucket: fake as unknown as R2Bucket,
    objects,
    operations,
    failing,
    seed(key, uploaded = new Date(), bytes = new Uint8Array([1, 2, 3])) {
      objects.set(key, { bytes, uploaded })
    },
  }
}

/** The app issues recorded so far, with their latest sample event. */
export function recordedIssues(db: NodeDb): { source: string; culprit: string | null; title: string; fingerprint: string; event: Record<string, unknown> }[] {
  return db.all<{ source: string; culprit: string | null; title: string; fingerprint: string; event: string }>(
    `SELECT issue.source, issue.culprit, issue.title, issue.fingerprint,
            (SELECT json_object('tags', json(sample.tags), 'context', json(sample.context), 'message', sample.message)
             FROM app_issue_events sample WHERE sample.issue_id = issue.id) AS event
     FROM app_issues issue ORDER BY issue.first_seen_at`,
  ).map((row) => ({ ...row, event: JSON.parse(row.event) as Record<string, unknown> }))
}

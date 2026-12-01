import type { Db } from '../db/types'

/**
 * Who is calling. This mirrors the three Postgres roles the original API
 * granted functions to:
 *  - `anon`: no session.
 *  - `authenticated`: a verified session; `userId` is the account id.
 *  - `service`: the server-side secret key (Schedule Engine worker, cron, and
 *    Worker-internal calls). `userId` is null, exactly as `auth.uid()` was.
 */
export type Role = 'anon' | 'authenticated' | 'service'

export interface Caller {
  role: Role
  /** The account id for `authenticated`, otherwise null. Never taken from request input. */
  userId: string | null
}

/**
 * Everything a ported function needs, passed explicitly. It replaces the
 * implicit Postgres session: `auth.uid()` is `ctx.userId`, `now()` is
 * `ctx.now`, `gen_random_uuid()` is `ctx.newId()`.
 */
export interface Ctx {
  readonly db: Db
  readonly role: Role
  /** `auth.uid()`: the signed-in account, or null for `anon` and `service`. */
  readonly userId: string | null
  /**
   * `now()`: the transaction timestamp, identical for every statement of one
   * RPC call. ISO-8601 UTC with milliseconds (`2026-08-01T12:00:00.000Z`).
   */
  readonly now: string
  /** `clock_timestamp()`: the current wall clock, which advances during a call. */
  clock(): string
  /** `gen_random_uuid()`. */
  newId(): string
  /** Cryptographically secure random bytes (`gen_random_bytes`). */
  randomBytes(length: number): Uint8Array
  /** Transaction-local switches that were Postgres settings (`set_config(..., true)`). */
  readonly flags: CtxFlags
  /**
   * The server's secret for keyed hashes of personal identifiers (rate-limit
   * subjects, the email digest in authentication logs). Null where no secret
   * is configured (tests that compare against the original database).
   */
  readonly hashKey: string | null
  /**
   * Registers a check that runs once, after the handler finishes and before
   * the transaction commits. This is how `DEFERRABLE INITIALLY DEFERRED`
   * constraint triggers are ported: write helpers queue the validation of the
   * rows they touched, and the final state is validated. Registering the same
   * `key` again replaces the earlier entry, so a row is validated once.
   * A check that throws rolls the whole call back.
   */
  atCommit(key: string, check: () => void): void
  /**
   * Runs `fn` in a savepoint: the port of a PL/pgSQL
   * `begin ... exception when ... then ...` block. When `fn` throws, its
   * database writes, the commit-time checks it queued, and its flag changes are
   * all undone, and the error is rethrown for the caller's `catch`.
   * Use this instead of `ctx.db.transaction` inside handlers.
   */
  savepoint<T>(fn: () => T): T
  /** A context for the same transaction acting as another caller. Only for server-internal composition; never derived from request input. */
  as(caller: Caller): Ctx
}

/** Runs every queued commit-time check, including ones queued by other checks. */
export function runCommitChecks(ctx: Ctx): void {
  const queue = commitQueues.get(ctx.flags)
  if (!queue) return
  const runs = new Map<string, number>()
  while (queue.size > 0) {
    const [key, check] = queue.entries().next().value as [string, () => void]
    queue.delete(key)
    const count = (runs.get(key) ?? 0) + 1
    // A check may legitimately be queued again by another check, but not without end.
    if (count > 50) throw new Error(`Commit-time check "${key}" keeps being re-queued.`)
    runs.set(key, count)
    check()
  }
}

// Keyed by the flags object, which is created once per transaction and shared by `ctx.as(...)` views.
const commitQueues = new WeakMap<CtxFlags, Map<string, () => void>>()

export interface CtxFlags {
  /** `app.suppress_event_logs = 'on'`: `writeEventLog` becomes a no-op. */
  suppressEventLogs: boolean
}

export interface Clock {
  /** Returns a strictly increasing ISO timestamp so two calls never share one. */
  next(): string
  /** The current wall clock without the monotonic guarantee. */
  peek(): string
}

/** Formats a Date the way every timestamp column stores it. */
export function isoTimestamp(date: Date): string {
  return date.toISOString()
}

/**
 * A wall clock that never returns the same millisecond twice. Postgres
 * timestamps had microsecond resolution; ordering by `created_at` relied on
 * consecutive calls getting distinct values.
 */
export function createClock(read: () => number = Date.now): Clock {
  let last = 0
  return {
    next() {
      const current = read()
      last = current > last ? current : last + 1
      return isoTimestamp(new Date(last))
    },
    peek() {
      return isoTimestamp(new Date(Math.max(read(), last)))
    },
  }
}

export interface CtxInit {
  db: Db
  caller: Caller
  clock: Clock
  /** Overrides the transaction timestamp; tests use this, production never does. */
  now?: string
  newId?: () => string
  randomBytes?: (length: number) => Uint8Array
  hashKey?: string | null
}

export function createCtx(init: CtxInit): Ctx {
  const now = init.now ?? init.clock.next()
  const flags: CtxFlags = { suppressEventLogs: false }
  const newId = init.newId ?? (() => crypto.randomUUID())
  const randomBytes = init.randomBytes ?? ((length: number) => crypto.getRandomValues(new Uint8Array(length)))
  const queue = new Map<string, () => void>()
  commitQueues.set(flags, queue)
  const build = (caller: Caller): Ctx => ({
    db: init.db,
    role: caller.role,
    userId: caller.role === 'authenticated' ? caller.userId : null,
    now,
    clock: () => init.clock.next(),
    newId,
    randomBytes,
    flags,
    hashKey: init.hashKey ?? null,
    atCommit: (key, check) => {
      queue.delete(key)
      queue.set(key, check)
    },
    savepoint: (fn) => {
      const queued = new Map(queue)
      const savedFlags = { ...flags }
      try {
        return init.db.transaction(fn)
      } catch (error) {
        queue.clear()
        for (const [key, check] of queued) queue.set(key, check)
        Object.assign(flags, savedFlags)
        throw error
      }
    },
    as: (next) => build(next),
  })
  return build(init.caller)
}

/** Adds seconds to an ISO timestamp (`now() + interval '5 minutes'`). */
export function addSeconds(iso: string, seconds: number): string {
  return isoTimestamp(new Date(Date.parse(iso) + seconds * 1000))
}

export const SECONDS = { minute: 60, hour: 3600, day: 86400 } as const

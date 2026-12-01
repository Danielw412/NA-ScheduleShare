import { test } from 'vitest'
import { createClock, type Caller } from '../../src/core/context'
import { ApiError } from '../../src/core/errors'
import { assertStorableJson } from '../../src/core/values'
import { applyMigrations } from '../../src/db/migrate'
import { migrations } from '../../src/db/migrations'
import { internalRpcs, publicRpcs } from '../../src/domain'
import { createAuthUser } from '../../src/auth/users'
import { executeRpc, inTransaction, type RpcRuntime } from '../../src/rpc/execute'
import { mergeRpcModules } from '../../src/rpc/registry'
import { openNodeDb, type NodeDb } from './nodeDb'
import { Oracle, oracleError, type OracleRole } from './oracle'
import { oracleAdapters } from './oracleAdapters'

/**
 * Dual-backend scenario tests.
 *
 * A scenario is written once and runs against two backends:
 *  - `oracle`: the original SQL in a real Postgres (see `oracle.ts`);
 *  - `port`: the TypeScript implementation on SQLite.
 *
 * Assertions inside the scenario must hold on both. In addition, every RPC
 * result and error is recorded, and the two recordings must be equal after
 * ids and timestamps are replaced by placeholders. A scenario that passes
 * therefore proves the port answers exactly as the old backend did, including
 * fields the author did not think to assert.
 *
 * Set `ORACLE=0` to run only the port while iterating.
 */

export type BackendKind = 'port' | 'oracle'

export interface UserOptions {
  /** Defaults to a deterministic id (`00000000-0000-4000-8000-0000000000NN`). */
  id?: string
  email?: string
  /** Already display-normalized, for example `Ada Lovelace`. */
  name?: string
  grade?: 9 | 10 | 11 | 12 | null
  privacy?: 'private' | 'classmates' | 'school'
  /** Whether onboarding is complete. Defaults to true. */
  onboarded?: boolean
  admin?: boolean
  superAdmin?: boolean
  /** A suspension reason; the account is suspended when set. */
  suspended?: string
}

export interface TestUser {
  id: string
  email: string
  name: string
}

export interface CallOptions {
  /** Sort array results before comparing backends (when the SQL had no ORDER BY). */
  unordered?: boolean
  /** Object keys whose values are random per backend (tokens) and must not be compared. */
  mask?: string[]
  /** Leave this call out of the cross-backend comparison entirely. */
  compare?: boolean
  /**
   * Who performs this call on the oracle, when that differs from the port.
   * Needed for functions the port only exposes server-side: in the original
   * database the `private` schema was usable by `authenticated` alone, so
   * some functions granted to `service_role` or `anon` could in practice only
   * run as a signed-in user or as the database owner (`'owner'`).
   */
  oracleCaller?: 'owner' | 'anon' | TestUser
}

export interface RpcFailure {
  code: string
  message: string
}

export interface CallerHandle {
  /** Calls an RPC and returns its JSON result; throws when the RPC fails. */
  rpc<T = unknown>(name: string, args?: Record<string, unknown>, options?: CallOptions): Promise<T>
  /** Calls an RPC that must fail and returns its error. */
  rpcError(name: string, args?: Record<string, unknown>, options?: CallOptions): Promise<RpcFailure>
}

export interface ScenarioBackend {
  readonly kind: BackendKind
  /** Creates an account exactly as sign-up does, then applies the options. */
  user(options?: UserOptions): Promise<TestUser>
  /** A signed-out caller. */
  readonly anon: CallerHandle
  /** The server-side caller (Schedule Engine worker, cron, Worker-internal). */
  readonly service: CallerHandle
  /** A signed-in caller. */
  as(user: TestUser | string): CallerHandle
  /**
   * Privileged SQL for arranging state the API cannot reach (backdating rows,
   * inserting fixtures). One statement per dialect; `?` placeholders in
   * SQLite, `$1` in Postgres. Not part of the comparison.
   */
  sql<T = Record<string, unknown>>(statements: { pg: string; sqlite: string }, params?: unknown[]): Promise<T[]>
  /** Like `sql`, but the rows are recorded and compared across backends. */
  inspect<T = Record<string, unknown>>(label: string, statements: { pg: string; sqlite: string }, params?: unknown[], options?: CallOptions): Promise<T[]>
}

interface TranscriptEntry {
  /** Who called what; `args` are normalized like results, so an id returned by one call can be passed to the next. */
  label: { caller: string; call: string; args?: unknown }
  value: unknown
  options: CallOptions
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const TIMESTAMP = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}(:?\d{2})?)?$/
const IDENTIFIER_MESSAGE = /^[a-z][a-z0-9_]*$/
/** Ids created by `backend.user()` are the same on both backends and are compared verbatim. */
const FIXTURE_ID = /^00000000-0000-4000-8000-0000000000\d\d$/
/** Errors raised by the database engine itself; their wording differs between Postgres and SQLite. */
const ENGINE_ERROR_CODES = new Set(['23502', '23503', '23505', '23514'])

function describeCaller(role: Caller['role'], userId: string | null): string {
  return role === 'authenticated' ? `user ${userId}` : role
}

/** Replaces ids and timestamps with placeholders so two backends can be compared. */
function normalizeTranscript(entries: TranscriptEntry[]): unknown[] {
  const ids = new Map<string, string>()
  const walk = (value: unknown, mask: Set<string>): unknown => {
    if (typeof value === 'string') {
      if (FIXTURE_ID.test(value)) return value.toLowerCase()
      if (UUID.test(value)) {
        const key = value.toLowerCase()
        if (!ids.has(key)) ids.set(key, `<id:${ids.size + 1}>`)
        return ids.get(key)
      }
      if (TIMESTAMP.test(value)) return '<time>'
      return value
    }
    if (Array.isArray(value)) return value.map((item) => walk(item, mask))
    if (value && typeof value === 'object') {
      const result: Record<string, unknown> = {}
      for (const key of Object.keys(value as Record<string, unknown>).sort()) {
        // defineProperty, so a key such as "__proto__" is compared like any other.
        Object.defineProperty(result, key, {
          value: mask.has(key) ? '<masked>' : walk((value as Record<string, unknown>)[key], mask),
          enumerable: true, writable: true, configurable: true,
        })
      }
      return result
    }
    return value
  }
  return entries.filter((entry) => entry.options.compare !== false).map((entry) => {
    let value = walk(entry.value, new Set(entry.options.mask ?? []))
    if (entry.options.unordered && Array.isArray(value)) {
      value = [...value].sort((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right)))
    }
    return { call: walk(entry.label, new Set(entry.options.mask ?? [])), value }
  })
}

/**
 * Error messages are compared exactly, with two exceptions: constraint
 * violations reported by the database engine itself (the wording names
 * engine-specific objects), and API-layer resolution errors (`PGRST*`).
 * A custom `raise exception` message is always compared.
 */
function comparableFailure(failure: RpcFailure): RpcFailure {
  if (IDENTIFIER_MESSAGE.test(failure.message)) return failure
  if (ENGINE_ERROR_CODES.has(failure.code) || failure.code.startsWith('PGRST')) return { code: failure.code, message: '<engine message>' }
  // Which object a role lacks privileges on (function, schema, table) is a detail of the Postgres grant layout.
  if (failure.code === '42501' && failure.message.startsWith('permission denied for ')) return { code: failure.code, message: '<permission denied>' }
  return failure
}

abstract class BaseBackend implements ScenarioBackend {
  abstract readonly kind: BackendKind
  readonly transcript: TranscriptEntry[] = []
  private userCount = 0

  protected abstract call(role: Caller['role'], userId: string | null, name: string, args: Record<string, unknown>, options: CallOptions): Promise<unknown>
  protected abstract failureOf(error: unknown): RpcFailure | null
  protected abstract createUser(user: TestUser, options: UserOptions): Promise<void>
  abstract sql<T = Record<string, unknown>>(statements: { pg: string; sqlite: string }, params?: unknown[]): Promise<T[]>

  private handle(role: Caller['role'], userId: string | null): CallerHandle {
    const label = (name: string, args: Record<string, unknown>) => ({ caller: describeCaller(role, userId), call: name, args })
    return {
      rpc: async <T>(name: string, args: Record<string, unknown> = {}, options: CallOptions = {}): Promise<T> => {
        try {
          const value = await this.call(role, userId, name, args, options)
          this.transcript.push({ label: label(name, args), value, options })
          return value as T
        } catch (error) {
          const failure = this.failureOf(error)
          if (!failure) throw error
          this.transcript.push({ label: label(name, args), value: { error: comparableFailure(failure) }, options })
          throw new Error(`[${this.kind}] ${name} failed with ${failure.code}: ${failure.message}`, { cause: error })
        }
      },
      rpcError: async (name: string, args: Record<string, unknown> = {}, options: CallOptions = {}): Promise<RpcFailure> => {
        let value: unknown
        try {
          value = await this.call(role, userId, name, args, options)
        } catch (error) {
          const failure = this.failureOf(error)
          if (!failure) throw error
          this.transcript.push({ label: label(name, args), value: { error: comparableFailure(failure) }, options })
          return failure
        }
        this.transcript.push({ label: label(name, args), value, options })
        throw new Error(`[${this.kind}] ${name} was expected to fail but returned ${JSON.stringify(value)}`)
      },
    }
  }

  get anon(): CallerHandle {
    return this.handle('anon', null)
  }

  get service(): CallerHandle {
    return this.handle('service', null)
  }

  as(user: TestUser | string): CallerHandle {
    return this.handle('authenticated', typeof user === 'string' ? user : user.id)
  }

  async user(options: UserOptions = {}): Promise<TestUser> {
    this.userCount += 1
    const index = String(this.userCount).padStart(2, '0')
    const user: TestUser = {
      id: options.id ?? `00000000-0000-4000-8000-0000000000${index}`,
      email: options.email ?? `student${index}@example.com`,
      name: options.name ?? `Student Number${numberWord(this.userCount)}`,
    }
    await this.createUser(user, options)
    return user
  }

  async inspect<T = Record<string, unknown>>(label: string, statements: { pg: string; sqlite: string }, params: unknown[] = [], options: CallOptions = {}): Promise<T[]> {
    const rows = await this.sql<T>(statements, params)
    this.transcript.push({ label: { caller: 'inspect', call: label }, value: rows, options })
    return rows
  }
}

function parseJsonText(value: unknown): unknown {
  if (typeof value !== 'string' || value.length < 2) return value
  const first = value[0]
  const last = value[value.length - 1]
  if (!((first === '{' && last === '}') || (first === '[' && last === ']'))) return value
  try {
    return JSON.parse(value)
  } catch {
    return value
  }
}

/** Names must survive display normalization unchanged, so digits are spelled out. */
function numberWord(value: number): string {
  const words = ['Zero', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine', 'Ten', 'Eleven', 'Twelve', 'Thirteen', 'Fourteen', 'Fifteen', 'Sixteen', 'Seventeen', 'Eighteen', 'Nineteen', 'Twenty']
  return words[value] ?? `Extra${'x'.repeat(value)}`
}

class PortBackend extends BaseBackend {
  readonly kind = 'port' as const
  private readonly db: NodeDb
  private readonly publicRuntime: RpcRuntime
  private readonly serviceRuntime: RpcRuntime

  constructor() {
    super()
    this.db = openNodeDb()
    applyMigrations(this.db, migrations)
    const clock = createClock()
    this.publicRuntime = { db: this.db, clock, registry: publicRpcs }
    // The server-side caller also reaches the functions that are not routed over HTTP.
    this.serviceRuntime = { db: this.db, clock, registry: mergeRpcModules({ public: publicRpcs, internal: internalRpcs }) }
  }

  close(): void {
    this.db.close()
  }

  protected async call(role: Caller['role'], userId: string | null, name: string, args: Record<string, unknown>): Promise<unknown> {
    // The Worker validates every request body before it reaches the database (src/routes/rpc.ts).
    assertStorableJson(args)
    const runtime = role === 'service' ? this.serviceRuntime : this.publicRuntime
    // Results cross a JSON boundary in production; do the same here so `undefined` and class instances cannot leak.
    return JSON.parse(JSON.stringify(executeRpc(runtime, { role, userId }, name, args) ?? null))
  }

  protected failureOf(error: unknown): RpcFailure | null {
    return error instanceof ApiError ? { code: error.code, message: error.message } : null
  }

  protected async createUser(user: TestUser, options: UserOptions): Promise<void> {
    inTransaction(this.publicRuntime, { role: 'service', userId: null }, (ctx) => {
      // The original backend had no notion of an unproven email, so fixtures count as verified.
      createAuthUser(ctx, { id: user.id, email: user.email, providerName: user.name, emailVerified: true })
    })
    const grade = options.grade === undefined ? 10 : options.grade
    this.db.run(
      'UPDATE profiles SET grade = ?, privacy_setting = ?, onboarding_completed = ? WHERE id = ?',
      grade, options.privacy ?? 'classmates', options.onboarded === false ? 0 : 1, user.id,
    )
    if (options.admin) this.db.run(`INSERT INTO user_roles (user_id, role) VALUES (?, 'administrator')`, user.id)
    if (options.superAdmin) this.db.run('INSERT INTO super_admins (user_id) VALUES (?)', user.id)
    if (options.suspended) {
      this.db.run(
        `UPDATE account_moderation SET suspended_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), suspension_reason = ? WHERE user_id = ?`,
        options.suspended, user.id,
      )
    }
  }

  async sql<T = Record<string, unknown>>(statements: { pg: string; sqlite: string }, params: unknown[] = []): Promise<T[]> {
    const bound = params.map((param) => (typeof param === 'boolean' ? (param ? 1 : 0) : param)) as (string | number | null)[]
    // JSON and array columns are text in SQLite; parse them so rows compare with Postgres jsonb/array values.
    return this.db.all<Record<string, unknown>>(statements.sqlite, ...bound).map((row) => {
      const parsed: Record<string, unknown> = {}
      for (const [key, value] of Object.entries(row)) parsed[key] = parseJsonText(value)
      return parsed as T
    })
  }
}

class OracleBackend extends BaseBackend {
  readonly kind = 'oracle' as const

  constructor(private readonly oracle: Oracle) {
    super()
  }

  async close(): Promise<void> {
    await this.oracle.close()
  }

  protected async call(role: Caller['role'], userId: string | null, name: string, args: Record<string, unknown>, options: CallOptions): Promise<unknown> {
    let pgRole: OracleRole = role === 'service' ? 'service_role' : role
    let pgUserId = userId
    if (options.oracleCaller === 'owner') {
      pgRole = 'postgres'
    } else if (options.oracleCaller === 'anon') {
      pgRole = 'anon'
      pgUserId = null
    } else if (options.oracleCaller) {
      pgRole = 'authenticated'
      pgUserId = options.oracleCaller.id
    }
    const adapter = oracleAdapters[name]
    if (adapter) return adapter(this.oracle, pgRole, pgUserId, args)
    return this.oracle.rpc(pgRole, pgUserId, name, args)
  }

  protected failureOf(error: unknown): RpcFailure | null {
    const failure = oracleError(error)
    return failure.code === 'UNKNOWN' ? null : failure
  }

  protected async createUser(user: TestUser, options: UserOptions): Promise<void> {
    await this.oracle.sql(
      `insert into auth.users (id, email, raw_user_meta_data) values ($1, $2, jsonb_build_object('full_name', $3::text))`,
      [user.id, user.email, user.name],
    )
    const grade = options.grade === undefined ? 10 : options.grade
    // Fixture adjustments are not user actions: keep them out of the event log, as the port's raw updates are.
    await this.oracle.pg.exec('begin')
    try {
      await this.oracle.pg.exec(`select set_config('app.suppress_event_logs', 'on', true)`)
      await this.oracle.sql(
        `update public.profiles set grade = $2, privacy_setting = $3::public.privacy_setting, onboarding_completed = $4 where id = $1`,
        [user.id, grade, options.privacy ?? 'classmates', options.onboarded !== false],
      )
      if (options.admin) await this.oracle.sql(`insert into private.user_roles (user_id, role) values ($1, 'administrator')`, [user.id])
      if (options.superAdmin) await this.oracle.sql(`insert into private.super_admins (user_id) values ($1)`, [user.id])
      if (options.suspended) {
        await this.oracle.sql(`update private.account_moderation set suspended_at = now(), suspension_reason = $2 where user_id = $1`, [user.id, options.suspended])
      }
      await this.oracle.pg.exec('commit')
    } catch (error) {
      await this.oracle.pg.exec('rollback')
      throw error
    }
  }

  async sql<T = Record<string, unknown>>(statements: { pg: string; sqlite: string }, params: unknown[] = []): Promise<T[]> {
    return this.oracle.sql<T>(statements.pg, params)
  }
}

export interface ScenarioOptions {
  /** Restrict the scenario to one backend, with the reason (for behaviour that is intentionally new or was never in SQL). */
  only?: { backend: BackendKind; reason: string }
  timeoutMs?: number
}

const oracleEnabled = process.env.ORACLE !== '0'

export function scenario(name: string, body: (backend: ScenarioBackend) => Promise<void>, options: ScenarioOptions = {}): void {
  test(name, async () => {
    const runOracle = oracleEnabled && options.only?.backend !== 'port'
    const runPort = options.only?.backend !== 'oracle'
    let oracleTranscript: unknown[] | null = null
    let portTranscript: unknown[] | null = null

    if (runOracle) {
      const backend = new OracleBackend(await Oracle.open())
      try {
        await body(backend)
        oracleTranscript = normalizeTranscript(backend.transcript)
      } catch (error) {
        throw relabel(error, 'oracle (original Postgres backend)')
      } finally {
        await backend.close()
      }
    }
    if (runPort) {
      const backend = new PortBackend()
      try {
        await body(backend)
        portTranscript = normalizeTranscript(backend.transcript)
      } catch (error) {
        throw relabel(error, 'port (Cloudflare backend)')
      } finally {
        backend.close()
      }
    }
    if (oracleTranscript && portTranscript) {
      const { expect } = await import('vitest')
      expect(portTranscript, 'The port must return exactly what the original backend returned.').toEqual(oracleTranscript)
    }
  }, options.timeoutMs ?? 60_000)
}

function relabel(error: unknown, backend: string): unknown {
  if (error instanceof Error) {
    error.message = `[${backend}] ${error.message}`
    return error
  }
  return new Error(`[${backend}] ${String(error)}`)
}

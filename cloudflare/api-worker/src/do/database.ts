import { DurableObject } from 'cloudflare:workers'
import { importStatus, isImportOperation } from '../admin/import'
import { Backend } from '../backend'
import { durableDb } from '../db/durableDb'
import { applyMigrations } from '../db/migrate'
import { migrations } from '../db/migrations'
import type { Db } from '../db/types'
import type { AppEnv } from '../env'
import { wireBackend } from '../wiring'

/**
 * The database. One instance (named `primary`) holds all application data in
 * its SQLite storage and executes every operation synchronously, one at a
 * time, inside a transaction.
 *
 * Keep this class thin: behaviour lives in `Backend` so it can be tested on
 * an in-memory database.
 */
export class ScheduleShareDatabase extends DurableObject<AppEnv> {
  private readonly db: Db
  private readonly backend: Backend

  constructor(ctx: DurableObjectState, env: AppEnv) {
    super(ctx, env)
    this.db = durableDb(ctx.storage)
    // Synchronous, so no request is served before the schema is current.
    applyMigrations(this.db, migrations)
    if (!env.AUTH_HASH_KEY) throw new Error('AUTH_HASH_KEY is not configured.')
    this.backend = wireBackend(new Backend(this.db, { hashKey: env.AUTH_HASH_KEY }))
  }

  /** Invokes one public method of `Backend`. The Worker calls this through the typed `backend()` helper in `env.ts`. */
  invoke(method: string, args: unknown[]): unknown {
    const target = this.backend as unknown as Record<string, unknown>
    if (!Object.prototype.hasOwnProperty.call(Backend.prototype, method) || method === 'constructor' || typeof target[method] !== 'function') {
      throw new Error(`Unknown backend operation: ${method}`)
    }
    // While a data import is in progress the database is partial: nothing but
    // the import may read or write it (requests, cron jobs, issue reports).
    if (!isImportOperation(method) && importStatus(this.db).inProgress) {
      throw new Error('A data import is in progress; the database is unavailable until it finishes.')
    }
    return (target[method] as (...values: unknown[]) => unknown).apply(this.backend, args)
  }
}

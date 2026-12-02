import type { Db, RunResult, SqlParam } from './types'

/** The parts of `DurableObjectStorage` this adapter needs. */
export interface DurableSqlStorage {
  sql: {
    exec(query: string, ...bindings: unknown[]): {
      toArray(): Record<string, unknown>[]
    }
  }
  transactionSync<T>(closure: () => T): T
}

/**
 * Durable Object SQLite binds JavaScript booleans as the text 'true'/'false'
 * and rejects bigint, so parameters are normalized here.
 */
function bind(param: SqlParam): unknown {
  if (param === undefined) return null
  if (typeof param === 'boolean') return param ? 1 : 0
  return param
}

/**
 * `Db` on a SQLite-backed Durable Object. `transactionSync` nests: an inner
 * call behaves as a savepoint, so a caught inner failure rolls back only the
 * inner writes.
 */
export function durableDb(storage: DurableSqlStorage): Db {
  return {
    all<T extends object>(sql: string, ...params: SqlParam[]): T[] {
      return storage.sql.exec(sql, ...params.map(bind)).toArray() as T[]
    },
    get<T extends object>(sql: string, ...params: SqlParam[]): T | undefined {
      const rows = storage.sql.exec(sql, ...params.map(bind)).toArray()
      return rows.length > 0 ? (rows[0] as T) : undefined
    },
    value<T>(sql: string, ...params: SqlParam[]): T | undefined {
      const rows = storage.sql.exec(sql, ...params.map(bind)).toArray()
      if (rows.length === 0) return undefined
      const keys = Object.keys(rows[0])
      return (keys.length > 0 ? rows[0][keys[0]] : undefined) as T | undefined
    },
    run(sql: string, ...params: SqlParam[]): RunResult {
      // The cursor must be consumed for the statement to finish executing.
      storage.sql.exec(sql, ...params.map(bind)).toArray()
      // `rowsWritten` also counts index and trigger writes; `changes()` is the number of rows the statement itself changed.
      const rows = storage.sql.exec('SELECT changes() AS changes').toArray()
      return { changes: Number(rows[0]?.changes ?? 0) }
    },
    script(sql: string): void {
      storage.sql.exec(sql).toArray()
    },
    transaction<T>(fn: () => T): T {
      return storage.transactionSync(() => {
        const result = fn()
        // A promise would let the transaction commit before the work finished.
        if (result !== null && typeof result === 'object' && typeof (result as { then?: unknown }).then === 'function') {
          throw new Error('A transaction callback must be synchronous; it returned a promise.')
        }
        return result
      })
    },
  }
}

import { DatabaseSync, type SQLInputValue, type StatementSync } from 'node:sqlite'
import type { Db, RunResult, SqlParam } from '../../src/db/types'

/**
 * `Db` on Node's built-in SQLite, for tests and local tooling. It behaves like
 * the Durable Object adapter: foreign keys on, nested transactions as
 * savepoints, booleans bound as 0/1.
 */
export interface NodeDb extends Db {
  close(): void
  readonly raw: DatabaseSync
}

function bind(param: SqlParam): SQLInputValue {
  if (param === undefined) return null
  if (typeof param === 'boolean') return param ? 1 : 0
  if (param instanceof ArrayBuffer) return new Uint8Array(param)
  return param
}

/**
 * Durable Object SQLite is stricter than a default SQLite build. Enforcing
 * the same limits here makes a query that would fail in production fail in
 * tests too. https://developers.cloudflare.com/durable-objects/platform/limits/
 */
const MAX_BOUND_PARAMETERS = 100
const MAX_STATEMENT_BYTES = 100_000
const MAX_LIKE_PATTERN_BYTES = 50
const TRANSACTION_STATEMENT = /^\s*(BEGIN|COMMIT|END|ROLLBACK|SAVEPOINT|RELEASE)\b/i
const USES_PATTERN_MATCH = /\b(LIKE|GLOB)\b/i
const PATTERN_LITERAL = /\b(?:LIKE|GLOB)\s+'((?:[^']|'')*)'/gi
const BLOCKED_FUNCTIONS = /\b(sqlite_version|sqlite_source_id|load_extension)\s*\(/i
const encoder = new TextEncoder()

function assertProductionLimits(sql: string, params: readonly SqlParam[]): void {
  if (params.length > MAX_BOUND_PARAMETERS) {
    throw new Error(`too many SQL variables: ${params.length} bound parameters (Durable Objects allow ${MAX_BOUND_PARAMETERS}). Pass lists as one JSON parameter and use json_each(?).`)
  }
  if (sql.length > MAX_STATEMENT_BYTES / 4 && encoder.encode(sql).length > MAX_STATEMENT_BYTES) {
    throw new Error(`SQL statement exceeds ${MAX_STATEMENT_BYTES} bytes, the Durable Object limit.`)
  }
  if (TRANSACTION_STATEMENT.test(sql)) {
    throw new Error('Transaction statements are rejected by Durable Object SQLite. Use db.transaction().')
  }
  if (BLOCKED_FUNCTIONS.test(sql)) {
    throw new Error('This SQL function is not authorized in Durable Object SQLite.')
  }
  for (const literal of sql.matchAll(PATTERN_LITERAL)) {
    if (encoder.encode(literal[1]).length > MAX_LIKE_PATTERN_BYTES) {
      throw new Error(`LIKE or GLOB pattern too complex: a pattern literal exceeds ${MAX_LIKE_PATTERN_BYTES} bytes, the Durable Object limit.`)
    }
  }
  if (USES_PATTERN_MATCH.test(sql)) {
    for (const param of params) {
      if (typeof param === 'string' && param.length > MAX_LIKE_PATTERN_BYTES / 4 && encoder.encode(param).length > MAX_LIKE_PATTERN_BYTES) {
        throw new Error(`A LIKE/GLOB query has a text parameter longer than ${MAX_LIKE_PATTERN_BYTES} bytes, the Durable Object pattern limit. Match in TypeScript or use instr().`)
      }
    }
  }
}

/** node:sqlite returns null-prototype rows; plain objects compare and serialize like the Durable Object's. */
function plainRow(row: unknown): Record<string, unknown> {
  return { ...(row as Record<string, unknown>) }
}

export function openNodeDb(path = ':memory:'): NodeDb {
  const raw = new DatabaseSync(path)
  raw.exec('PRAGMA foreign_keys = ON')
  const statements = new Map<string, StatementSync>()
  let depth = 0

  const prepare = (sql: string): StatementSync => {
    let statement = statements.get(sql)
    if (!statement) {
      statement = raw.prepare(sql)
      if (statements.size > 2000) statements.clear()
      statements.set(sql, statement)
    }
    return statement
  }

  const db: NodeDb = {
    raw,
    all<T extends object>(sql: string, ...params: SqlParam[]): T[] {
      assertProductionLimits(sql, params)
      return prepare(sql).all(...params.map(bind)).map(plainRow) as T[]
    },
    get<T extends object>(sql: string, ...params: SqlParam[]): T | undefined {
      assertProductionLimits(sql, params)
      const row = prepare(sql).get(...params.map(bind))
      return row === undefined ? undefined : (plainRow(row) as T)
    },
    value<T>(sql: string, ...params: SqlParam[]): T | undefined {
      assertProductionLimits(sql, params)
      const row = prepare(sql).get(...params.map(bind)) as Record<string, unknown> | undefined
      if (!row) return undefined
      const keys = Object.keys(row)
      return (keys.length > 0 ? row[keys[0]] : undefined) as T | undefined
    },
    run(sql: string, ...params: SqlParam[]): RunResult {
      assertProductionLimits(sql, params)
      const result = prepare(sql).run(...params.map(bind))
      return { changes: Number(result.changes) }
    },
    script(sql: string): void {
      for (const literal of sql.matchAll(PATTERN_LITERAL)) {
        if (encoder.encode(literal[1]).length > MAX_LIKE_PATTERN_BYTES) {
          throw new Error(`LIKE or GLOB pattern too complex: a pattern literal exceeds ${MAX_LIKE_PATTERN_BYTES} bytes, the Durable Object limit.`)
        }
      }
      raw.exec(sql)
    },
    transaction<T>(fn: () => T): T {
      const outermost = depth === 0
      const savepoint = `sp_${depth}`
      raw.exec(outermost ? 'BEGIN IMMEDIATE' : `SAVEPOINT ${savepoint}`)
      depth += 1
      try {
        const result = fn()
        if (result !== null && typeof result === 'object' && typeof (result as { then?: unknown }).then === 'function') {
          throw new Error('A transaction callback must be synchronous; it returned a promise.')
        }
        raw.exec(outermost ? 'COMMIT' : `RELEASE SAVEPOINT ${savepoint}`)
        return result
      } catch (error) {
        // Covers a failing callback and a failing COMMIT alike: undo this level, whatever state it is in.
        try {
          raw.exec(outermost ? 'ROLLBACK' : `ROLLBACK TO SAVEPOINT ${savepoint}; RELEASE SAVEPOINT ${savepoint}`)
        } catch {
          // The engine already rolled the transaction back.
        }
        throw error
      } finally {
        depth -= 1
      }
    },
    close(): void {
      statements.clear()
      raw.close()
    },
  }
  return db
}

/**
 * The one database interface every ported function uses.
 *
 * It is deliberately synchronous: production runs inside a SQLite-backed
 * Durable Object (`ctx.storage.sql`), tests run on `node:sqlite`. A handler
 * therefore reads, validates, and writes without ever yielding, and the whole
 * RPC runs inside a single transaction (see `rpc/execute.ts`).
 */
export type SqlValue = string | number | null | ArrayBuffer | Uint8Array

/** A row as returned by SQLite: booleans are 0/1, JSON and arrays are text. */
export type Row = Record<string, SqlValue>

export interface RunResult {
  /** Rows inserted, updated, or deleted by the statement (not by triggers). */
  changes: number
}

export interface Db {
  /** Every row of a query. */
  all<T extends object = Row>(sql: string, ...params: SqlParam[]): T[]
  /** The first row of a query, or undefined when there is none. */
  get<T extends object = Row>(sql: string, ...params: SqlParam[]): T | undefined
  /** The first column of the first row, or undefined when there is no row. */
  value<T = SqlValue>(sql: string, ...params: SqlParam[]): T | undefined
  /** Executes a single write statement. */
  run(sql: string, ...params: SqlParam[]): RunResult
  /** Executes a multi-statement script without parameters (migrations only). */
  script(sql: string): void
  /**
   * Runs `fn` atomically. Nested calls create a savepoint: when the inner
   * function throws, only its own writes are rolled back, which is how
   * PL/pgSQL `begin ... exception when ...` blocks are ported.
   */
  transaction<T>(fn: () => T): T
}

/**
 * Values accepted as bound parameters. Booleans are converted to 0/1 and
 * `undefined` to NULL by the adapters so call sites stay readable.
 */
export type SqlParam = SqlValue | boolean | undefined

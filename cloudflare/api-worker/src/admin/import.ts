import { createHash } from 'node:crypto'
import { BOOTSTRAP_SUPER_ADMIN_EMAIL } from '../core/guards'
import type { Migration } from '../db/migrate'
import type { Db, SqlValue } from '../db/types'

/**
 * The generic loader for the one-time production data import (Supabase ->
 * this database). It knows nothing about individual tables: the exporter
 * (`tools/migrate/export.ts`) already converted every value to this schema's
 * representation, so a batch is just column names plus rows of strings,
 * integers and nulls.
 *
 * Lifecycle, driven by `tools/migrate` through `routes/adminImport.ts`:
 *
 *   deployedSchema  migration ids + fingerprint, compared with the bundle
 *                   before anything is deleted
 *   beginImport     refuses a different schema or a different import already
 *                   in progress, records the import marker (with the run's
 *                   import id) and deletes every row of every table (seeded
 *                   rows included), children before parents
 *   importRows      inserts one batch of one table (one statement, `json_each`)
 *   finishImport    `PRAGMA foreign_key_check`, no privileged account with an
 *                   unproven password, every table's checksum equal to the
 *                   manifest; only then is the marker cleared
 *   tableChecksum   row count + SHA-256 of the canonical serialization
 *
 * Every write names the import id `beginImport` recorded. A second import
 * started while one is in progress is refused (unless the operator takes over
 * explicitly), and a batch or finish from another run fails, so two runs can
 * never interleave.
 *
 * Foreign keys stay ON throughout. A Durable Object cannot switch them off
 * (every request runs in an implicit transaction, where `PRAGMA foreign_keys`
 * has no effect), so the client sends tables in `loadOrder` (every parent
 * table before its children) and, inside a table with a reference to itself,
 * referenced rows before the rows that point at them. SQLite checks immediate
 * foreign keys at the end of each statement, so references inside one batch
 * need no particular order. A row whose parent is missing is rejected with
 * its batch, naming its primary key.
 *
 * Every step is safe to repeat:
 *  - Repeating the active begin preserves loaded rows. Finished and superseded run IDs cannot restart.
 *  - A batch is deduplicated by primary key: a row whose primary key is
 *    already stored with identical values is skipped, so a batch re-sent after
 *    a lost response does not duplicate anything. A stored row with the same
 *    key but different values is a conflict and fails the batch. This was
 *    chosen over `INSERT OR REPLACE` (which would silently delete rows that
 *    collide on any UNIQUE constraint) and over batch sequence numbers (which
 *    would not catch two different source rows sharing a key).
 *  - `finishImport` repeated after success verifies again and reports that it
 *    had already finished.
 *  - Rows are accepted only while the marker exists, so a stray batch after
 *    `finishImport` fails instead of changing live data.
 */

/** A value as the bundle carries it: TEXT, INTEGER, or NULL. */
export type ImportValue = string | number | null

export type ImportErrorCode =
  | 'no_import_in_progress'
  | 'import_in_progress'
  | 'import_mismatch'
  | 'invalid_import_id'
  | 'confirmation_required'
  | 'schema_mismatch'
  | 'unknown_table'
  | 'invalid_columns'
  | 'invalid_rows'
  | 'row_rejected'
  | 'row_conflict'
  | 'foreign_key_violations'
  | 'privileged_unproven_password'
  | 'verification_failed'
  | 'invalid_expected'
  | 'schema_cycle'
  | 'unsupported_value'

/** A failure the operator must act on. Messages name tables, columns and primary keys only, never row contents. */
export class ImportError extends Error {
  readonly code: ImportErrorCode
  readonly details: unknown

  constructor(code: ImportErrorCode, message: string, details: unknown = null) {
    super(message)
    this.name = 'ImportError'
    this.code = code
    this.details = details
  }
}

/** Created by `beginImport`, dropped by `finishImport`. Its presence means "an import is in progress". */
export const IMPORT_MARKER_TABLE = '_import_state'

/** The phrase `beginImport` requires, because it deletes every row of the database. */
export const IMPORT_CONFIRMATION = 'replace-all-data'

/** Rows per page when reading a table back for its checksum. */
const CHECKSUM_PAGE_ROWS = 1000

/** How many foreign key violations are listed in an error. */
const MAX_REPORTED_VIOLATIONS = 50

/**
 * Largest serialized batch. The batch is bound as one parameter, and Durable
 * Object SQLite limits a string to 2 MB; the client stays far below this.
 */
export const MAX_BATCH_PAYLOAD_BYTES = 1_900_000

const utf8 = new TextEncoder()

/** An import id: what the CLI generates per run (`bundle-<manifest hash>-<random>`). */
const IMPORT_ID = /^[A-Za-z0-9._:-]{8,200}$/
const SHA256_HEX = /^[0-9a-f]{64}$/

// ------------------------------------------------------------------ schema identity

export interface SchemaIdentity {
  /** Migration ids, in order. */
  migrations: string[]
  /** SHA-256 over every migration's id and SQL. */
  fingerprint: string
}

/** The fingerprint of a migration list: a bundle only loads into the exact schema it was exported for. */
export function schemaIdentity(list: readonly Migration[]): SchemaIdentity {
  const hash = createHash('sha256')
  for (const migration of list) hash.update(`${migration.id}\n${migration.sql}\n`, 'utf8')
  return { migrations: list.map((migration) => migration.id), fingerprint: hash.digest('hex') }
}

export interface DeployedSchema extends SchemaIdentity {
  /** Ids recorded in `schema_migrations` of this database, in order. */
  applied: string[]
  /** True when the database applied exactly the migrations this code carries. */
  consistent: boolean
}

/** What this Worker's code defines, and whether its database applied exactly that. */
export function deployedSchema(db: Db, list: readonly Migration[]): DeployedSchema {
  const identity = schemaIdentity(list)
  const applied = db.all<{ id: string }>('SELECT id FROM schema_migrations ORDER BY id').map((row) => row.id)
  return { ...identity, applied, consistent: JSON.stringify(applied) === JSON.stringify([...identity.migrations].sort()) }
}

// ------------------------------------------------------------------ canonical serialization

/**
 * The canonical column order of a table: names sorted by UTF-16 code unit,
 * which for these ASCII names is byte order. The exporter writes bundle rows
 * in this order and the checksum reads them back in it.
 */
export function canonicalColumns(names: readonly string[]): string[] {
  return [...names].sort((left, right) => (left < right ? -1 : left > right ? 1 : 0))
}

/**
 * One row, serialized: the JSON array of its values in canonical column order,
 * then a newline. This is exactly a line of the bundle's NDJSON file, so the
 * file's SHA-256 is the table checksum.
 */
export function canonicalLine(values: readonly ImportValue[]): string {
  return `${JSON.stringify(values)}\n`
}

/**
 * The order rows are checksummed in: by primary key, comparing values the way
 * SQLite's BINARY collation does (NULL first, then numbers by value, then text
 * by UTF-8 bytes). The exporter sorts bundle files with this, so a file's
 * SHA-256 equals the checksum of the table it was loaded into.
 */
export function compareKeyValues(left: readonly ImportValue[], right: readonly ImportValue[]): number {
  for (let index = 0; index < Math.max(left.length, right.length); index += 1) {
    const order = compareValue(left[index] ?? null, right[index] ?? null)
    if (order !== 0) return order
  }
  return 0
}

function rank(value: ImportValue): number {
  return value === null ? 0 : typeof value === 'number' ? 1 : 2
}

function compareValue(left: ImportValue, right: ImportValue): number {
  const byRank = rank(left) - rank(right)
  if (byRank !== 0) return byRank
  if (typeof left === 'number' && typeof right === 'number') return left - right
  if (typeof left === 'string' && typeof right === 'string') {
    if (left === right) return 0
    const a = utf8.encode(left)
    const b = utf8.encode(right)
    for (let index = 0; index < Math.min(a.length, b.length); index += 1) {
      if (a[index] !== b[index]) return a[index] - b[index]
    }
    return a.length - b.length
  }
  return 0
}

/** Incremental SHA-256 over canonical lines; memory stays bounded however large the table is. */
export class TableHasher {
  private readonly hash = createHash('sha256')
  rows = 0

  add(values: readonly ImportValue[]): void {
    this.hash.update(canonicalLine(values), 'utf8')
    this.rows += 1
  }

  digest(): { rows: number; sha256: string } {
    return { rows: this.rows, sha256: this.hash.digest('hex') }
  }
}

// ------------------------------------------------------------------ schema introspection

export interface ColumnInfo {
  name: string
  /** Declared type (`TEXT`, `INTEGER`, ...). */
  type: string
  notNull: boolean
  /** 1-based position in the primary key, 0 when not part of it. */
  pk: number
}

export interface ForeignKeyInfo {
  /** `PRAGMA foreign_key_list` id, as reported by `foreign_key_check`. */
  id: number
  parent: string
  from: string[]
  to: string[]
  onDelete: string
}

function isInternalTable(name: string): boolean {
  // `sqlite_*`: SQLite's own tables. `_*`: Durable Object internals (`_cf_*`) and the import marker.
  return name === 'schema_migrations' || name.startsWith('sqlite_') || name.startsWith('_')
}

/** Every application and auth table, derived from the live schema. */
export function importTables(db: Db): string[] {
  return db
    .all<{ name: string }>(`SELECT name FROM sqlite_schema WHERE type = 'table' ORDER BY name`)
    .map((row) => row.name)
    .filter((name) => !isInternalTable(name))
}

/** Quotes an identifier that has already been validated against the schema. */
function quoted(name: string): string {
  return `"${name.replace(/"/g, '""')}"`
}

function requireTable(db: Db, table: unknown): string {
  if (typeof table !== 'string' || !importTables(db).includes(table)) {
    throw new ImportError('unknown_table', `Unknown table ${JSON.stringify(typeof table === 'string' ? table.slice(0, 80) : table)}.`)
  }
  return table
}

export function tableColumns(db: Db, table: string): ColumnInfo[] {
  const name = requireTable(db, table)
  return db
    .all<{ name: string; type: string; notnull: number; pk: number }>(`PRAGMA table_info(${quoted(name)})`)
    .map((row) => ({ name: row.name, type: row.type, notNull: row.notnull === 1, pk: row.pk }))
}

export function primaryKey(columns: readonly ColumnInfo[]): string[] {
  return columns.filter((column) => column.pk > 0).sort((left, right) => left.pk - right.pk).map((column) => column.name)
}

export function foreignKeys(db: Db, table: string): ForeignKeyInfo[] {
  const name = requireTable(db, table)
  const rows = db.all<{ id: number; seq: number; table: string; from: string; to: string | null; on_delete: string }>(`PRAGMA foreign_key_list(${quoted(name)})`)
  const byId = new Map<number, ForeignKeyInfo>()
  for (const row of [...rows].sort((left, right) => left.id - right.id || left.seq - right.seq)) {
    let key = byId.get(row.id)
    if (!key) {
      key = { id: row.id, parent: row.table, from: [], to: [], onDelete: row.on_delete }
      byId.set(row.id, key)
    }
    key.from.push(row.from)
    key.to.push(row.to ?? '')
  }
  // A reference without explicit columns points at the parent's primary key.
  for (const key of byId.values()) {
    if (key.to.every((column) => column === '')) key.to = primaryKey(tableColumns(db, key.parent))
  }
  return [...byId.values()]
}

/**
 * Every import table, each parent table before the tables that reference it
 * (references of a table to itself are ignored here; see the file comment).
 * Ties are broken by name, so the order is stable. A cycle between different
 * tables cannot be loaded with foreign keys on and is refused.
 */
export function loadOrder(db: Db): string[] {
  const tables = importTables(db)
  const parents = new Map<string, Set<string>>()
  for (const table of tables) {
    parents.set(table, new Set(foreignKeys(db, table).map((key) => key.parent).filter((parent) => parent !== table)))
  }
  const ordered: string[] = []
  const placed = new Set<string>()
  while (ordered.length < tables.length) {
    const ready = tables.filter((table) => !placed.has(table) && [...(parents.get(table) ?? [])].every((parent) => placed.has(parent)))
    if (ready.length === 0) {
      const stuck = tables.filter((table) => !placed.has(table))
      throw new ImportError('schema_cycle', `Foreign keys form a cycle between ${stuck.join(', ')}; these tables cannot be loaded.`)
    }
    for (const table of ready) {
      ordered.push(table)
      placed.add(table)
    }
  }
  return ordered
}

// ------------------------------------------------------------------ import mode

function markerPresent(db: Db): boolean {
  const exists = db.get(`SELECT 1 AS present FROM sqlite_schema WHERE type = 'table' AND name = ?`, IMPORT_MARKER_TABLE) !== undefined
  return exists && db.get(`SELECT 1 AS present FROM ${quoted(IMPORT_MARKER_TABLE)} WHERE singleton = 1`) !== undefined
}

export interface ImportStatus {
  inProgress: boolean
  importId: string | null
  startedAt: string | null
}

export function importStatus(db: Db): ImportStatus {
  if (!markerPresent(db)) return { inProgress: false, importId: null, startedAt: null }
  const row = db.get<{ import_id: string; started_at: string }>(`SELECT import_id, started_at FROM ${quoted(IMPORT_MARKER_TABLE)} WHERE singleton = 1`)
  return { inProgress: true, importId: row?.import_id ?? null, startedAt: row?.started_at ?? null }
}

function requireImportId(importId: unknown): string {
  if (typeof importId !== 'string' || !IMPORT_ID.test(importId)) {
    throw new ImportError('invalid_import_id', 'importId must be 8 to 200 characters of letters, digits and . _ : -')
  }
  return importId
}

/** Fails unless an import is in progress and it is the one `importId` names. */
export function requireActiveImport(db: Db, importId: unknown): string {
  const id = requireImportId(importId)
  const status = importStatus(db)
  if (!status.inProgress) throw new ImportError('no_import_in_progress', 'No import is in progress. Call begin first.')
  if (status.importId !== id) {
    throw new ImportError('import_mismatch', `Another import (${status.importId}) is in progress; this request belongs to ${id}.`, { activeImportId: status.importId })
  }
  return id
}

// ------------------------------------------------------------------ begin

export interface BeginImportInput {
  /** Identifier of this run; every later request must repeat it. */
  importId: string
  /** Must equal `IMPORT_CONFIRMATION`. */
  confirm: string
  /** ISO timestamp recorded in the marker. */
  startedAt: string
  /** The fingerprint of the schema the bundle was exported for. */
  expectedFingerprint: string
  /** Replace an import with a different id that is still in progress (an abandoned run). */
  takeover?: boolean
}

export interface BeginImportResult {
  /** Every import table, in load order (`loadOrder`). */
  tables: string[]
  /** Rows deleted per table, seeded rows included. */
  deleted: Record<string, number>
  /** The import id this replaced with `takeover`, if any. */
  replacedImportId: string | null
}

/**
 * Starts an import: records the
 * marker and empties every table (children first, so no foreign key blocks a
 * delete), in one transaction. Nothing is deleted when the schema differs from
 * the bundle's or another run's import is in progress.
 */
export function beginImport(db: Db, schema: DeployedSchema, input: BeginImportInput): BeginImportResult {
  if (input.confirm !== IMPORT_CONFIRMATION) {
    throw new ImportError('confirmation_required', `Beginning an import deletes every row; pass confirm = "${IMPORT_CONFIRMATION}".`)
  }
  const importId = requireImportId(input.importId)
  if (!schema.consistent || input.expectedFingerprint !== schema.fingerprint) {
    throw new ImportError(
      'schema_mismatch',
      'The bundle was exported for a different database schema than this Worker runs. Nothing was deleted. Deploy the Worker built from the same commit as the migration tools.',
      { deployed: schema.migrations, applied: schema.applied, fingerprint: schema.fingerprint },
    )
  }
  const status = importStatus(db)
  const tables = loadOrder(db)
  if (status.importId === importId) return { tables, deleted: {}, replacedImportId: null }
  if (db.get('SELECT 1 FROM _import_runs WHERE import_id = ?', importId)) {
    throw new ImportError('import_mismatch', 'This import has finished or was superseded. A replacement needs a new import ID.')
  }
  if (status.inProgress && status.importId !== importId && input.takeover !== true) {
    throw new ImportError(
      'import_in_progress',
      `Import ${status.importId} (started ${status.startedAt}) is still in progress. Nothing was deleted. If that run is dead, begin again with takeover.`,
      { activeImportId: status.importId, startedAt: status.startedAt },
    )
  }
  const replacedImportId = status.inProgress && status.importId !== importId ? status.importId : null
  const deleted: Record<string, number> = {}
  db.transaction(() => {
    db.run('INSERT INTO _import_runs (import_id) VALUES (?)', importId)
    db.run("UPDATE _picture_writes SET state = 'cancel' WHERE state = 'uploading'")
    db.run(`CREATE TABLE IF NOT EXISTS ${quoted(IMPORT_MARKER_TABLE)} (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
      import_id TEXT NOT NULL,
      started_at TEXT NOT NULL
    ) STRICT`)
    db.run(
      `INSERT INTO ${quoted(IMPORT_MARKER_TABLE)} (singleton, import_id, started_at) VALUES (1, ?, ?)
       ON CONFLICT (singleton) DO UPDATE SET import_id = excluded.import_id, started_at = excluded.started_at`,
      importId, input.startedAt,
    )
    // Cascades may empty a table before its own turn; count what each statement removed.
    for (const table of [...tables].reverse()) deleted[table] = db.run(`DELETE FROM ${quoted(table)}`).changes
  })
  return { tables, deleted, replacedImportId }
}

// ------------------------------------------------------------------ rows

export interface ImportRowsResult {
  inserted: number
  /** Rows already stored with identical values (a re-sent batch). */
  skipped: number
}

function validValue(value: unknown): value is ImportValue {
  return value === null || typeof value === 'string' || (typeof value === 'number' && Number.isFinite(value))
}

function describeKey(pk: readonly string[], values: readonly unknown[]): string {
  return pk.map((column, index) => `${column}=${JSON.stringify(values[index])}`).join(', ')
}

function sqliteMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  // Engine messages name constraints, tables and columns; keep them short.
  return message.replace(/\s+/g, ' ').slice(0, 300)
}

/**
 * Inserts one batch into one table. `columns` must name every column of the
 * table exactly once (nothing is left to a default); `rows` are arrays in the
 * same order. Table and column names are checked against the live schema
 * before they are used in SQL.
 */
export function importRows(db: Db, importId: unknown, table: unknown, columns: unknown, rows: unknown): ImportRowsResult {
  requireActiveImport(db, importId)
  const name = requireTable(db, table)
  const info = tableColumns(db, name)
  const known = new Set(info.map((column) => column.name))

  if (!Array.isArray(columns) || !columns.every((column) => typeof column === 'string')) {
    throw new ImportError('invalid_columns', `${name}: columns must be an array of column names.`)
  }
  const names = columns as string[]
  const unknown = names.filter((column) => !known.has(column))
  if (unknown.length > 0) throw new ImportError('invalid_columns', `${name}: unknown column(s) ${unknown.map((column) => JSON.stringify(column.slice(0, 80))).join(', ')}.`)
  if (new Set(names).size !== names.length) throw new ImportError('invalid_columns', `${name}: a column is listed twice.`)
  const missing = info.filter((column) => !names.includes(column.name)).map((column) => column.name)
  if (missing.length > 0) throw new ImportError('invalid_columns', `${name}: missing column(s) ${missing.join(', ')}; every column must be supplied.`)

  if (!Array.isArray(rows)) throw new ImportError('invalid_rows', `${name}: rows must be an array.`)
  const pk = primaryKey(info)
  const pkIndex = pk.map((column) => names.indexOf(column))
  const seen = new Set<string>()
  rows.forEach((row, index) => {
    if (!Array.isArray(row) || row.length !== names.length) {
      throw new ImportError('invalid_rows', `${name}: row ${index} of the batch must be an array of ${names.length} values.`)
    }
    const bad = row.findIndex((value) => !validValue(value))
    if (bad >= 0) throw new ImportError('invalid_rows', `${name}: row ${index} of the batch, column ${names[bad]}: values must be strings, numbers or null.`)
    const key = JSON.stringify(pkIndex.map((position) => row[position]))
    if (seen.has(key)) throw new ImportError('row_conflict', `${name}: the batch contains the primary key (${describeKey(pk, pkIndex.map((position) => row[position]))}) twice.`)
    seen.add(key)
  })
  if (rows.length === 0) return { inserted: 0, skipped: 0 }
  const payload = JSON.stringify(rows)
  if (payload.length * 3 > MAX_BATCH_PAYLOAD_BYTES && utf8.encode(payload).length > MAX_BATCH_PAYLOAD_BYTES) {
    throw new ImportError('invalid_rows', `${name}: the batch is larger than ${MAX_BATCH_PAYLOAD_BYTES} bytes; send fewer rows per batch.`)
  }

  const value = (position: number) => `json_extract(j.value, '$[${position}]')`
  const columnList = names.map(quoted).join(', ')
  const selectList = names.map((_, position) => value(position)).join(', ')
  const keyMatch = pk.map((column, index) => `t.${quoted(column)} = ${value(pkIndex[index])}`).join(' AND ')
  const sameRow = names.map((column, position) => `t.${quoted(column)} IS ${value(position)}`).join(' AND ')
  const conflictSql = `SELECT ${pkIndex.map((position, index) => `${value(position)} AS k${index}`).join(', ')}
    FROM json_each(?) AS j JOIN ${quoted(name)} AS t ON ${keyMatch} WHERE NOT (${sameRow}) LIMIT 5`
  // `WHERE true` resolves the parsing ambiguity between a join's ON and the upsert clause.
  const insertSql = `INSERT INTO ${quoted(name)} (${columnList}) SELECT ${selectList} FROM json_each(?) AS j WHERE true
    ON CONFLICT (${pk.map(quoted).join(', ')}) DO NOTHING`

  try {
    return db.transaction(() => {
      const conflicts = db.all<Record<string, SqlValue>>(conflictSql, payload)
      if (conflicts.length > 0) {
        const keys = conflicts.map((conflict) => `(${describeKey(pk, pk.map((_, index) => conflict[`k${index}`]))})`)
        throw new ImportError('row_conflict', `${name}: already holds different values for primary key ${keys.join(', ')}.`, { table: name, keys: conflicts })
      }
      const inserted = db.run(insertSql, payload).changes
      return { inserted, skipped: rows.length - inserted }
    })
  } catch (error) {
    if (error instanceof ImportError) throw error
    throw diagnoseBatch(db, name, pk, pkIndex, insertSql, rows as ImportValue[][], error)
  }
}

/** Finds the first row of a failed batch that the schema rejects, without keeping any of the batch. */
function diagnoseBatch(db: Db, table: string, pk: string[], pkIndex: number[], insertSql: string, rows: ImportValue[][], batchError: unknown): ImportError {
  const rollback = new Error('diagnosis complete')
  let found: ImportError | null = null
  try {
    db.transaction(() => {
      for (let index = 0; index < rows.length; index += 1) {
        try {
          db.transaction(() => db.run(insertSql, JSON.stringify([rows[index]])))
        } catch (error) {
          const key = describeKey(pk, pkIndex.map((position) => rows[index][position]))
          found = new ImportError('row_rejected', `${table} (${key}): ${sqliteMessage(error)}`, { table, primaryKey: Object.fromEntries(pk.map((column, i) => [column, rows[index][pkIndex[i]]])) })
          break
        }
      }
      throw rollback
    })
  } catch (error) {
    if (error !== rollback) throw error
  }
  return found ?? new ImportError('row_rejected', `${table}: the batch was rejected: ${sqliteMessage(batchError)}`, { table })
}

// ------------------------------------------------------------------ finish

export interface ForeignKeyViolation {
  table: string
  /** The offending row's primary key, or null for a table without rowid. */
  primaryKey: Record<string, SqlValue> | null
  columns: string[]
  parent: string
}

/** What the manifest says each table must hold. */
export type ExpectedTables = Record<string, { rows: number; sha256: string }>

export interface FinishImportInput {
  importId: unknown
  expected: unknown
  release?: string
  pictureRevision?: number
}

export interface FinishImportResult {
  /** False when the import had already finished (a repeated finish); the database was verified again either way. */
  finished: boolean
  checksums: TableChecksum[]
}

/** Every import table must be listed exactly once, with a row count and a SHA-256. */
function parseExpected(db: Db, expected: unknown): ExpectedTables {
  if (expected === null || typeof expected !== 'object' || Array.isArray(expected)) {
    throw new ImportError('invalid_expected', 'expected must map every table to { rows, sha256 }.')
  }
  const entries = expected as Record<string, unknown>
  const tables = importTables(db)
  const unknown = Object.keys(entries).filter((table) => !tables.includes(table))
  const missing = tables.filter((table) => !Object.prototype.hasOwnProperty.call(entries, table))
  if (unknown.length > 0 || missing.length > 0) {
    throw new ImportError('invalid_expected', `expected must list exactly the import tables (missing: ${missing.join(', ') || 'none'}; unknown: ${unknown.map((table) => JSON.stringify(table.slice(0, 80))).join(', ') || 'none'}).`)
  }
  const parsed: ExpectedTables = {}
  for (const table of tables) {
    const entry = entries[table] as { rows?: unknown; sha256?: unknown } | null
    if (!entry || typeof entry !== 'object' || !Number.isSafeInteger(entry.rows) || (entry.rows as number) < 0 || typeof entry.sha256 !== 'string' || !SHA256_HEX.test(entry.sha256)) {
      throw new ImportError('invalid_expected', `expected.${table} must be { rows: <count>, sha256: <64 hex digits> }.`)
    }
    parsed[table] = { rows: entry.rows as number, sha256: entry.sha256 }
  }
  return parsed
}

/** Every table's checksum, and the tables whose checksum differs from `expected`. */
export function verifyTables(db: Db, expected: ExpectedTables): { checksums: TableChecksum[]; mismatched: string[] } {
  const checksums = importTables(db).map((table) => tableChecksum(db, table))
  const mismatched = checksums
    .filter((checksum) => checksum.rows !== expected[checksum.table]?.rows || checksum.sha256 !== expected[checksum.table]?.sha256)
    .map((checksum) => checksum.table)
  return { checksums, mismatched }
}

function verificationFailure(checksums: TableChecksum[], mismatched: string[], expected: ExpectedTables): ImportError {
  const lines = mismatched.map((table) => {
    const actual = checksums.find((checksum) => checksum.table === table)
    return `${table}: ${actual?.rows ?? 0} rows stored, ${expected[table].rows} expected${actual?.rows === expected[table].rows ? ' (same count, different content)' : ''}`
  })
  return new ImportError('verification_failed', `${mismatched.length} table(s) differ from the manifest:\n${lines.join('\n')}`, { mismatched })
}

/**
 * Accounts that may administer the site (an administrator role, a granted
 * super administrator, or the bootstrap address) must not sign in with a
 * password nobody proved the mailbox for: Supabase never confirmed addresses,
 * so such a password may belong to whoever registered the address first. The
 * exporter drops these passwords; this refuses a bundle that kept one.
 */
export function privilegedUnprovenPasswords(db: Db): string[] {
  return db.all<{ id: string }>(
    `SELECT u.id FROM auth_users u
     WHERE u.password_verifier IS NOT NULL AND u.email_verified_at IS NULL
       AND (EXISTS (SELECT 1 FROM user_roles r WHERE r.user_id = u.id)
            OR EXISTS (SELECT 1 FROM super_admins s WHERE s.user_id = u.id)
            OR u.email_normalized = ?)
     ORDER BY u.id`,
    BOOTSTRAP_SUPER_ADMIN_EMAIL,
  ).map((row) => row.id)
}

/**
 * Ends the import. In order: every reference resolves (`PRAGMA
 * foreign_key_check`, failing with table, row key, columns and parent), no
 * privileged account keeps an unproven password, and every table's row count
 * and checksum equal the manifest's. Only then is the marker dropped. Any
 * failure leaves the marker, so the site stays closed to everything but the
 * import. Repeating finish after success verifies again and changes nothing.
 */
export function finishImport(db: Db, input: FinishImportInput): FinishImportResult {
  if (db.get("SELECT 1 FROM _picture_writes WHERE state IN ('uploading', 'delete', 'cancel') LIMIT 1")) {
    throw new ImportError('verification_failed', 'Profile picture uploads or deletions are outstanding. Retry verification after they finish.')
  }
  const expected = parseExpected(db, input.expected)
  const receipt = db.get<{ import_id: string | null; picture_revision: number }>('SELECT import_id, picture_revision FROM _cutover WHERE singleton = 1')!
  if (input.pictureRevision !== undefined && input.pictureRevision !== receipt.picture_revision) {
    throw new ImportError('verification_failed', 'The profile picture inventory changed during verification. Verify it again.')
  }
  if (!markerPresent(db)) {
    if (requireImportId(input.importId) !== receipt.import_id) throw new ImportError('import_mismatch', 'This run has no completed import.')
    const { checksums, mismatched } = verifyTables(db, expected)
    if (mismatched.length > 0) throw verificationFailure(checksums, mismatched, expected)
    return { finished: false, checksums }
  }
  requireActiveImport(db, input.importId)
  assertNoDanglingReferences(db)
  const privileged = privilegedUnprovenPasswords(db)
  if (privileged.length > 0) {
    throw new ImportError(
      'privileged_unproven_password',
      `${privileged.length} privileged account(s) have a password but no proven email address: ${privileged.join(', ')}. Export again with the current tools; they reset these passwords.`,
      { userIds: privileged },
    )
  }
  const { checksums, mismatched } = verifyTables(db, expected)
  if (mismatched.length > 0) throw verificationFailure(checksums, mismatched, expected)
  db.transaction(() => {
    db.run('UPDATE _cutover SET import_id = ?, release = ?, opened = 0 WHERE singleton = 1', requireImportId(input.importId), input.release ?? null)
    db.run(`DROP TABLE ${quoted(IMPORT_MARKER_TABLE)}`)
  })
  return { finished: true, checksums }
}

function assertNoDanglingReferences(db: Db): void {
  const raw = db.all<{ table: string; rowid: number | null; parent: string; fkid: number }>('PRAGMA foreign_key_check')
  if (raw.length > 0) {
    const keysByTable = new Map<string, ForeignKeyInfo[]>()
    const pkByTable = new Map<string, string[]>()
    const violations: ForeignKeyViolation[] = raw.slice(0, MAX_REPORTED_VIOLATIONS).map((row) => {
      if (!keysByTable.has(row.table)) keysByTable.set(row.table, foreignKeys(db, row.table))
      if (!pkByTable.has(row.table)) pkByTable.set(row.table, primaryKey(tableColumns(db, row.table)))
      const key = keysByTable.get(row.table)?.find((candidate) => candidate.id === row.fkid)
      const pk = pkByTable.get(row.table) ?? []
      const located = row.rowid === null || row.rowid === undefined
        ? undefined
        : db.get<Record<string, SqlValue>>(`SELECT ${pk.map(quoted).join(', ')} FROM ${quoted(row.table)} WHERE rowid = ?`, row.rowid)
      return { table: row.table, primaryKey: located ?? null, columns: key?.from ?? [], parent: row.parent }
    })
    const summary = new Map<string, number>()
    for (const row of raw) {
      const key = `${row.table} -> ${row.parent} (constraint #${row.fkid})`
      summary.set(key, (summary.get(key) ?? 0) + 1)
    }
    const lines = violations.map((violation) => {
      const key = violation.primaryKey ? Object.entries(violation.primaryKey).map(([column, value]) => `${column}=${JSON.stringify(value)}`).join(', ') : 'row without rowid'
      return `${violation.table} (${key}).${violation.columns.join('+')} -> ${violation.parent}: no such parent row`
    })
    throw new ImportError(
      'foreign_key_violations',
      `${raw.length} dangling reference(s):\n${lines.join('\n')}${raw.length > violations.length ? `\n... and ${raw.length - violations.length} more` : ''}`,
      { total: raw.length, byConstraint: Object.fromEntries(summary), violations },
    )
  }
}

// ------------------------------------------------------------------ while importing

/** The backend operations the import itself uses; every other one is refused while an import is in progress. */
/**
 * Operations the database accepts while an import is in progress: the import
 * itself, and the R2 free-tier accounting its picture uploads need, which
 * uses only internal tables the import neither copies nor replaces.
 */
export function isImportOperation(method: string): boolean {
  return method.startsWith('dataImport') || method === 'r2Reserve' || method === 'r2Forget'
}

// ------------------------------------------------------------------ checksum

export interface TableChecksum {
  table: string
  rows: number
  sha256: string
}

/**
 * Row count and SHA-256 over the canonical serialization of every row, read
 * in primary-key order (BINARY collation, the same byte order the exporter
 * sorted by), one page at a time.
 */
export function tableChecksum(db: Db, table: unknown): TableChecksum {
  const name = requireTable(db, table)
  const info = tableColumns(db, name)
  const columns = canonicalColumns(info.map((column) => column.name))
  const pk = primaryKey(info)
  if (pk.length === 0) throw new ImportError('unknown_table', `${name} has no primary key; it cannot be checksummed.`)
  const pkPositions = pk.map((column) => columns.indexOf(column))
  const select = `SELECT ${columns.map(quoted).join(', ')} FROM ${quoted(name)}`
  const order = `ORDER BY ${pk.map((column) => `${quoted(column)} COLLATE BINARY`).join(', ')} LIMIT ${CHECKSUM_PAGE_ROWS}`
  const after = `WHERE (${pk.map(quoted).join(', ')}) > (${pk.map(() => '?').join(', ')})`
  const hasher = new TableHasher()
  let last: SqlValue[] | null = null
  for (;;) {
    const page: Record<string, SqlValue>[] = last === null
      ? db.all<Record<string, SqlValue>>(`${select} ${order}`)
      : db.all<Record<string, SqlValue>>(`${select} ${after} ${order}`, ...last)
    for (const row of page) {
      const values = columns.map((column) => {
        const value = row[column]
        if (!validValue(value)) throw new ImportError('unsupported_value', `${name}.${column} holds a value that is not text, a number or null.`)
        return value
      })
      hasher.add(values)
      last = pkPositions.map((position) => values[position])
    }
    if (page.length < CHECKSUM_PAGE_ROWS) break
  }
  return { table: name, ...hasher.digest() }
}

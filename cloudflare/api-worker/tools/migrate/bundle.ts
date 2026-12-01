import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  canonicalColumns,
  canonicalLine,
  compareKeyValues,
  foreignKeys,
  loadOrder,
  primaryKey,
  schemaIdentity,
  tableColumns,
  type ForeignKeyInfo,
  type ImportValue,
} from '../../src/admin/import'
import { applyMigrations } from '../../src/db/migrate'
import { migrations } from '../../src/db/migrations'
import { openNodeDb } from '../../test/support/nodeDb'

/**
 * The migration bundle: what `export.ts` writes, `export-avatars.ts` adds
 * pictures to, and `import-cloudflare.ts` sends.
 *
 *   manifest.json            format, tool version, snapshot time, target schema
 *                            fingerprint, load order, one entry per table, and
 *                            the profile-picture objects `storage.objects` held
 *                            in the same snapshot (`storage`)
 *   report.json              ids and counts for the operator (never names,
 *                            emails or credentials)
 *   tables/<table>.ndjson    one canonical line per row (`canonicalLine` in
 *                            src/admin/import.ts): values in canonical column
 *                            order, rows sorted by primary key, so the file's
 *                            SHA-256 is the table checksum the Worker reports
 *   avatars/manifest.json    profile pictures (required, see export-avatars.ts),
 *                            bound to manifest.json by its SHA-256
 *   avatars/<user id>        picture bytes
 *
 * The bundle holds every account's email address and password verifier and
 * every schedule. Keep it on the operator's machine and delete it after the
 * cutover.
 */

export const BUNDLE_FORMAT = 'na-scheduleshare-migration-bundle'
/** 2: the manifest carries the snapshot's Storage inventory (`storage`). */
export const BUNDLE_FORMAT_VERSION = 2
export const TOOL_VERSION = '1.1.0'

/** The Supabase Storage bucket that held profile pictures (`<user id>/avatar`). */
export const PROFILE_PICTURE_BUCKET = 'profile-pictures'

export const MANIFEST_FILE = 'manifest.json'
export const REPORT_FILE = 'report.json'
export const TABLES_DIR = 'tables'
export const AVATARS_DIR = 'avatars'
export const AVATAR_MANIFEST_FILE = 'manifest.json'

export interface TargetColumn {
  name: string
  type: 'TEXT' | 'INTEGER'
  notNull: boolean
}

export interface TargetTable {
  name: string
  /** Canonical order (sorted by name). */
  columns: TargetColumn[]
  primaryKey: string[]
  foreignKeys: ForeignKeyInfo[]
}

export interface TargetSchema {
  tables: Map<string, TargetTable>
  /** Parents before children (`loadOrder` in src/admin/import.ts). */
  loadOrder: string[]
  migrationIds: string[]
  /** SHA-256 over every migration's id and SQL: the bundle only loads into the schema it was made for. */
  fingerprint: string
}

export class MigrationError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'MigrationError'
  }
}

/** The schema the Worker creates, read from an in-memory database with every migration applied. */
export function loadTargetSchema(): TargetSchema {
  const db = openNodeDb()
  try {
    applyMigrations(db, migrations, () => '2000-01-01T00:00:00.000Z')
    const order = loadOrder(db)
    const tables = new Map<string, TargetTable>()
    for (const name of order) {
      const info = tableColumns(db, name)
      const columns = canonicalColumns(info.map((column) => column.name)).map((columnName) => {
        const column = info.find((candidate) => candidate.name === columnName)
        if (!column) throw new MigrationError(`${name}.${columnName}: column vanished while reading the schema.`)
        const type = column.type.toUpperCase()
        if (type !== 'TEXT' && type !== 'INTEGER') throw new MigrationError(`${name}.${columnName}: target type ${column.type} is not supported by the bundle format.`)
        // An INTEGER PRIMARY KEY is a rowid alias and never NULL, whatever table_info says.
        return { name: columnName, type, notNull: column.notNull || (column.pk > 0 && type === 'INTEGER') } satisfies TargetColumn
      })
      tables.set(name, { name, columns, primaryKey: primaryKey(info), foreignKeys: foreignKeys(db, name) })
    }
    const identity = schemaIdentity(migrations)
    return { tables, loadOrder: order, migrationIds: identity.migrations, fingerprint: identity.fingerprint }
  } finally {
    db.close()
  }
}

// ------------------------------------------------------------------ manifest

export interface ManifestTable {
  table: string
  file: string
  /** Where the rows came from (`private.user_roles`, `auth.users`, ...) or null for a table that starts empty. */
  source: string | null
  columns: string[]
  primaryKey: string[]
  rows: number
  bytes: number
  sha256: string
}

/** One row of `storage.objects` in the profile-picture bucket, as the database snapshot saw it. */
export interface StorageObjectRecord {
  /** Object key, for example `<user id>/avatar`. */
  name: string
  /** `storage.objects.id`: random per object and project, so another project's object never has it. */
  id: string
  /** `storage.objects.version` where the source has that column; null otherwise. */
  version: string | null
  /** `metadata.eTag` (quoted MD5 for a single-part upload), `metadata.size` and `metadata.mimetype`, where present. */
  eTag: string | null
  size: number | null
  mimetype: string | null
  /** `storage.objects.updated_at`, ISO-8601 UTC. */
  updatedAt: string | null
}

/** The profile-picture bucket in the snapshot: what `export-avatars` must find in Storage, no more and no less. */
export interface StorageInventory {
  bucket: string
  /** `storage.buckets.created_at`, ISO-8601 UTC: identifies the project even when the bucket is empty. */
  bucketCreatedAt: string
  /** Sorted by name. */
  objects: StorageObjectRecord[]
}

export interface Manifest {
  format: typeof BUNDLE_FORMAT
  formatVersion: typeof BUNDLE_FORMAT_VERSION
  toolVersion: string
  createdAt: string
  /** `now()` of the source's snapshot transaction, ISO-8601 UTC. */
  sourceSnapshotAt: string
  targetSchema: { migrations: string[]; fingerprint: string }
  loadOrder: string[]
  tables: ManifestTable[]
  report: { file: string; sha256: string }
  storage: StorageInventory
}

export interface MustResetPassword {
  userId: string
  /**
   * `empty`: no password (for example a Google-only account); `not_bcrypt`; `cost_<n>`: bcrypt with a cost
   * other than 10; `privileged_unproven_email`: an administrator whose address nobody proved (see export.ts).
   */
  reason: string
  hasGoogleIdentity: boolean
}

export interface MigrationReport {
  users: number
  /** Accounts left out with `--exclude-unsupported-emails`, and everything that referenced them. */
  excludedUsers: string[]
  mustResetPassword: MustResetPassword[]
  passwordsMigrated: number
  /** Accounts whose email counts as proven after the move (an authoritative, verified Google identity). */
  emailVerifiedByGoogle: number
  googleIdentities: number
  /** Identities of other providers, which are not migrated. */
  otherIdentities: Record<string, number>
  /** Rows left out because they referenced an excluded account (ON DELETE CASCADE). */
  droppedRows: Record<string, number>
  /** References set to NULL because they pointed at an excluded account (ON DELETE SET NULL), per `table.column`. */
  nulledReferences: Record<string, number>
  /** Timestamps whose microseconds were cut to milliseconds. */
  timestampsTruncated: number
  /** Tables that start empty and why. */
  emptyTargetTables: Record<string, string>
}

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]'])

/**
 * The base URL of a service the tools send a secret to (the maintenance key,
 * the Supabase service key). HTTPS only, except to this machine (a local
 * `wrangler dev` rehearsal); no credentials, query or fragment.
 */
export function serviceBaseUrl(value: string, variable: string): string {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    throw new MigrationError(`${variable} is not a URL.`)
  }
  const loopback = LOOPBACK_HOSTS.has(url.hostname)
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) {
    throw new MigrationError(`${variable} must use https:// (plain http is allowed only for localhost).`)
  }
  if (url.username || url.password || url.search || url.hash) throw new MigrationError(`${variable} must not contain credentials, a query or a fragment.`)
  return url.toString().replace(/\/+$/, '')
}

export function sha256Hex(data: string | Uint8Array): string {
  return createHash('sha256').update(data).digest('hex')
}

export function sha256File(path: string): string {
  return sha256Hex(readFileSync(path))
}

export function tableFile(table: string): string {
  return `${TABLES_DIR}/${table}.ndjson`
}

/** Serializes rows already in canonical column order: sorted by primary key, one canonical line each. */
export function serializeTable(table: TargetTable, rows: ImportValue[][]): { text: string; rows: number } {
  const positions = table.primaryKey.map((column) => table.columns.findIndex((candidate) => candidate.name === column))
  const keyed = rows.map((row) => ({ row, key: positions.map((position) => row[position]) }))
  keyed.sort((left, right) => compareKeyValues(left.key, right.key))
  for (let index = 1; index < keyed.length; index += 1) {
    if (compareKeyValues(keyed[index - 1].key, keyed[index].key) === 0) {
      throw new MigrationError(`${table.name}: two rows share the primary key ${describeKey(table.primaryKey, keyed[index].key)}.`)
    }
  }
  return { text: keyed.map((entry) => canonicalLine(entry.row)).join(''), rows: keyed.length }
}

export function describeKey(columns: readonly string[], values: readonly ImportValue[]): string {
  return `(${columns.map((column, index) => `${column}=${JSON.stringify(values[index])}`).join(', ')})`
}

export function readManifest(dir: string): Manifest {
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(join(dir, MANIFEST_FILE), 'utf8'))
  } catch (error) {
    throw new MigrationError(`${MANIFEST_FILE} could not be read: ${error instanceof Error ? error.message : String(error)}`)
  }
  const manifest = parsed as Partial<Manifest>
  if (manifest.format !== BUNDLE_FORMAT || manifest.formatVersion !== BUNDLE_FORMAT_VERSION) {
    throw new MigrationError(`${MANIFEST_FILE} is not a version ${BUNDLE_FORMAT_VERSION} migration bundle. Export again with this version of the tools.`)
  }
  if (!Array.isArray(manifest.tables) || !Array.isArray(manifest.loadOrder) || !manifest.targetSchema || !manifest.report || !isStorageInventory(manifest.storage)) {
    throw new MigrationError(`${MANIFEST_FILE} is incomplete.`)
  }
  return manifest as Manifest
}

function isStorageInventory(value: unknown): value is StorageInventory {
  const inventory = value as Partial<StorageInventory> | null | undefined
  if (!inventory || inventory.bucket !== PROFILE_PICTURE_BUCKET || typeof inventory.bucketCreatedAt !== 'string' || !Array.isArray(inventory.objects)) return false
  const names = new Set<string>()
  for (const object of inventory.objects as Partial<StorageObjectRecord>[]) {
    if (!object || typeof object.name !== 'string' || object.name === '' || typeof object.id !== 'string' || object.id === '') return false
    if (names.has(object.name)) return false
    names.add(object.name)
    for (const field of ['version', 'eTag', 'mimetype', 'updatedAt'] as const) {
      if (object[field] !== null && typeof object[field] !== 'string') return false
    }
    if (object.size !== null && !(typeof object.size === 'number' && Number.isSafeInteger(object.size) && object.size >= 0)) return false
  }
  return true
}

/** The object's top-level folder (or its own name at the bucket root): what a root listing of the bucket shows. */
export function topLevelName(objectName: string): string {
  const slash = objectName.indexOf('/')
  return slash < 0 ? objectName : objectName.slice(0, slash)
}

/** Parses a Postgres or JSON timestamp to whole milliseconds since the epoch; null when it is not one. */
export function instantMs(text: unknown): number | null {
  if (typeof text !== 'string') return null
  const normalized = text.trim().replace(' ', 'T').replace(/(\.\d{3})\d+/, '$1').replace(/([+-]\d\d)$/, '$1:00')
  const ms = Date.parse(normalized)
  return Number.isNaN(ms) ? null : ms
}

/** Parses one bundle line; throws with the line number on anything that is not an array of the right width. */
export function parseLine(table: string, line: string, lineNumber: number, width: number): ImportValue[] {
  let value: unknown
  try {
    value = JSON.parse(line)
  } catch {
    throw new MigrationError(`${table}: line ${lineNumber} is not valid JSON.`)
  }
  if (!Array.isArray(value) || value.length !== width) throw new MigrationError(`${table}: line ${lineNumber} is not an array of ${width} values.`)
  for (const item of value) {
    if (!(item === null || typeof item === 'string' || (typeof item === 'number' && Number.isSafeInteger(item)))) {
      throw new MigrationError(`${table}: line ${lineNumber} holds a value that is not text, a safe integer or null.`)
    }
  }
  return value as ImportValue[]
}

/** Reads a table file back into rows. */
export function readTableRows(dir: string, entry: ManifestTable): ImportValue[][] {
  const text = readFileSync(join(dir, entry.file), 'utf8')
  if (text === '') return []
  if (!text.endsWith('\n')) throw new MigrationError(`${entry.table}: the file does not end with a newline (truncated?).`)
  return text.slice(0, -1).split('\n').map((line, index) => parseLine(entry.table, line, index + 1, entry.columns.length))
}

/**
 * Orders rows so that, for every reference of the table to itself, the
 * referenced row comes first. Otherwise the file order is kept. Fails on a
 * reference cycle between rows, which could not be inserted in batches.
 */
export function orderSelfReferences(table: TargetTable, rows: ImportValue[][]): ImportValue[][] {
  const selfKeys = table.foreignKeys.filter((key) => key.parent === table.name)
  if (selfKeys.length === 0) return rows
  const index = (column: string) => table.columns.findIndex((candidate) => candidate.name === column)
  const tupleKey = (row: ImportValue[], columns: string[]) => JSON.stringify(columns.map((column) => row[index(column)]))
  const owners = selfKeys.map((key) => {
    const map = new Map<string, number>()
    rows.forEach((row, position) => map.set(tupleKey(row, key.to), position))
    return map
  })
  const state = new Uint8Array(rows.length) // 0 new, 1 visiting, 2 placed
  const ordered: ImportValue[][] = []
  const visit = (start: number) => {
    const stack: { position: number; next: number }[] = [{ position: start, next: 0 }]
    state[start] = 1
    while (stack.length > 0) {
      const frame = stack[stack.length - 1]
      if (frame.next < selfKeys.length) {
        const key = selfKeys[frame.next]
        const map = owners[frame.next]
        frame.next += 1
        const row = rows[frame.position]
        if (key.from.some((column) => row[index(column)] === null)) continue
        const parent = map.get(tupleKey(row, key.from))
        if (parent === undefined || parent === frame.position || state[parent] === 2) continue
        if (state[parent] === 1) throw new MigrationError(`${table.name}: rows reference each other in a cycle through ${key.from.join('+')}.`)
        state[parent] = 1
        stack.push({ position: parent, next: 0 })
        continue
      }
      stack.pop()
      state[frame.position] = 2
      ordered.push(rows[frame.position])
    }
  }
  for (let position = 0; position < rows.length; position += 1) if (state[position] === 0) visit(position)
  return ordered
}

/**
 * Every reference in the bundle must resolve inside the bundle, exactly as the
 * Worker will check it. Returns one line per dangling reference (at most
 * `limit`) plus the total.
 */
export function danglingReferences(schema: TargetSchema, rowsByTable: Map<string, ImportValue[][]>, limit = 50): { total: number; lines: string[] } {
  const lines: string[] = []
  let total = 0
  for (const table of schema.loadOrder) {
    const info = schema.tables.get(table) as TargetTable
    const rows = rowsByTable.get(table) ?? []
    for (const key of info.foreignKeys) {
      const parent = schema.tables.get(key.parent)
      if (!parent) {
        total += rows.length
        continue
      }
      const parentIndex = key.to.map((column) => parent.columns.findIndex((candidate) => candidate.name === column))
      const present = new Set((rowsByTable.get(key.parent) ?? []).map((row) => JSON.stringify(parentIndex.map((position) => row[position]))))
      const childIndex = key.from.map((column) => info.columns.findIndex((candidate) => candidate.name === column))
      const pkIndex = info.primaryKey.map((column) => info.columns.findIndex((candidate) => candidate.name === column))
      for (const row of rows) {
        const values = childIndex.map((position) => row[position])
        if (values.some((value) => value === null)) continue
        if (present.has(JSON.stringify(values))) continue
        total += 1
        if (lines.length < limit) {
          lines.push(`${table} ${describeKey(info.primaryKey, pkIndex.map((position) => row[position]))}.${key.from.join('+')} -> ${key.parent}: no such row`)
        }
      }
    }
  }
  return { total, lines }
}

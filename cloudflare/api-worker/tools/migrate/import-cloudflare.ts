import { randomBytes } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  beginImport,
  deployedSchema,
  finishImport,
  ImportError,
  importRows,
  IMPORT_CONFIRMATION,
  MAX_BATCH_PAYLOAD_BYTES,
  tableChecksum,
  type ExpectedTables,
  type ImportValue,
} from '../../src/admin/import'
import { applyMigrations } from '../../src/db/migrate'
import { migrations } from '../../src/db/migrations'
import { MAX_AVATAR_BYTES, sniffImageType } from '../../src/routes/avatars'
import { openNodeDb } from '../../test/support/nodeDb'
import {
  AVATAR_MANIFEST_FILE,
  AVATARS_DIR,
  danglingReferences,
  loadTargetSchema,
  MANIFEST_FILE,
  MigrationError,
  orderSelfReferences,
  readManifest,
  readTableRows,
  serializeTable,
  serviceBaseUrl,
  sha256File,
  sha256Hex,
  type Manifest,
  type TargetSchema,
  type TargetTable,
} from './bundle'
import { planAvatars, readAvatarManifest, type AvatarEntry, type AvatarManifest } from './export-avatars'

/**
 * Sends a migration bundle to a deployed Worker over `/admin/import/*`
 * (src/routes/adminImport.ts) and proves the result:
 *
 *   1. validates the whole bundle locally, including a full load into a
 *      throwaway SQLite database with the Worker's own schema and loader
 *      (also all that `--dry-run` does)
 *   2. status   the Worker's schema must be the bundle's; checked before
 *               anything is deleted (and again by begin itself)
 *   3. begin    empties the target database under a new import id
 *   4. rows     table by table in load order, in bounded batches; a batch is
 *               idempotent, so a lost response is simply retried
 *   5. pictures R2 is made equal to the bundle: stale pictures removed,
 *               missing or different ones uploaded with their SHA-256
 *   6. finish   references, privileged passwords, every table's checksum and
 *               the R2 inventory are verified by the Worker; only then does
 *               the database leave import mode
 *
 * Every request carries the maintenance key in `X-Maintenance-Key` and
 * `X-Maintenance-Bypass`, goes only to an https:// URL (or localhost), and
 * never follows a redirect, so the key cannot leak to another host.
 */

const BCRYPT_HASH = /\$2[abxy]\$\d{2}\$[./A-Za-z0-9]{53}/
const DEFAULT_BATCH_BYTES = 256 * 1024
const DEFAULT_BATCH_ROWS = 1000

export interface ValidatedBundle {
  dir: string
  manifest: Manifest
  manifestSha256: string
  schema: TargetSchema
  rows: Map<string, ImportValue[][]>
  avatars: AvatarManifest
}

/** What `finish` must find: every table's row count and checksum from the manifest. */
export function expectedTables(manifest: Manifest): ExpectedTables {
  return Object.fromEntries(manifest.tables.map((entry) => [entry.table, { rows: entry.rows, sha256: entry.sha256 }]))
}

export function expectedAvatars(bundle: ValidatedBundle): AvatarEntry[] {
  return bundle.avatars.entries
}

/**
 * Checks everything that can be checked without the network: format, target
 * schema fingerprint, every file's size, SHA-256 and row count, every value's
 * type against the target column, canonical order and uniqueness of keys,
 * that every reference resolves inside the bundle, that no value looks like a
 * password hash, the profile pictures, and finally that the Worker's loader
 * accepts the whole bundle (`preflight`).
 */
export function validateBundle(dir: string): ValidatedBundle {
  const manifest = readManifest(dir)
  const manifestSha256 = sha256File(join(dir, MANIFEST_FILE))
  const schema = loadTargetSchema()
  if (manifest.targetSchema.fingerprint !== schema.fingerprint || JSON.stringify(manifest.targetSchema.migrations) !== JSON.stringify(schema.migrationIds)) {
    throw new MigrationError(`The bundle was exported for a different database schema (migrations ${manifest.targetSchema.migrations.join(', ')}). Export again with this version of the tools.`)
  }
  if (JSON.stringify(manifest.loadOrder) !== JSON.stringify(schema.loadOrder)) throw new MigrationError('The bundle load order does not match the target schema.')
  const reportPath = join(dir, manifest.report.file)
  if (manifest.report.file !== 'report.json' || !existsSync(reportPath) || sha256File(reportPath) !== manifest.report.sha256) throw new MigrationError(`${manifest.report.file} is missing or was changed.`)

  const listed = manifest.tables.map((entry) => entry.table)
  if (JSON.stringify(listed) !== JSON.stringify(schema.loadOrder)) {
    throw new MigrationError(`The bundle's tables do not match the target schema (missing: ${schema.loadOrder.filter((table) => !listed.includes(table)).join(', ') || 'none'}; unknown: ${listed.filter((table) => !schema.tables.has(table)).join(', ') || 'none'}; or listed out of load order).`)
  }

  const rows = new Map<string, ImportValue[][]>()
  for (const entry of manifest.tables) {
    const target = schema.tables.get(entry.table) as TargetTable
    if (JSON.stringify(entry.columns) !== JSON.stringify(target.columns.map((column) => column.name))) {
      throw new MigrationError(`${entry.table}: the bundle's columns differ from the target table (unknown or missing columns).`)
    }
    if (JSON.stringify(entry.primaryKey) !== JSON.stringify(target.primaryKey)) throw new MigrationError(`${entry.table}: the bundle's primary key differs from the target table.`)
    if (entry.file !== `tables/${entry.table}.ndjson`) throw new MigrationError(`${entry.table}: unexpected file name.`)
    const path = join(dir, entry.file)
    if (!existsSync(path)) throw new MigrationError(`${entry.file} is missing.`)
    const bytes = readFileSync(path)
    if (bytes.length !== entry.bytes || sha256Hex(bytes) !== entry.sha256) throw new MigrationError(`${entry.file} does not match the manifest (size or SHA-256): the bundle is corrupted or was edited.`)
    const tableRows = readTableRows(dir, entry)
    if (tableRows.length !== entry.rows) throw new MigrationError(`${entry.table}: ${tableRows.length} rows, the manifest says ${entry.rows}.`)
    tableRows.forEach((row, index) => {
      target.columns.forEach((column, position) => {
        const value = row[position]
        const where = `${entry.table} line ${index + 1}, column ${column.name}`
        if (value === null) {
          if (column.notNull) throw new MigrationError(`${where}: NULL in a NOT NULL column.`)
        } else if (column.type === 'INTEGER' ? typeof value !== 'number' : typeof value !== 'string') {
          throw new MigrationError(`${where}: expected ${column.type}.`)
        } else if (typeof value === 'string' && BCRYPT_HASH.test(value)) {
          throw new MigrationError(`${where}: looks like a bcrypt password hash; the bundle must never contain one.`)
        }
      })
      const size = Buffer.byteLength(JSON.stringify([row]))
      if (size > MAX_BATCH_PAYLOAD_BYTES) throw new MigrationError(`${entry.table} line ${index + 1}: the row alone is larger than one import batch may be.`)
    })
    // Canonical order, unique keys and canonical formatting in one comparison.
    if (serializeTable(target, tableRows).text !== bytes.toString('utf8')) {
      throw new MigrationError(`${entry.table}: rows are not in canonical form (order, duplicates or formatting).`)
    }
    orderSelfReferences(target, tableRows)
    rows.set(entry.table, tableRows)
  }

  const dangling = danglingReferences(schema, rows)
  if (dangling.total > 0) throw new MigrationError(`${dangling.total} reference(s) in the bundle do not resolve:\n${dangling.lines.join('\n')}`)

  const avatars = readAvatarManifest(dir)
  const userIds = new Set((rows.get('auth_users') ?? []).map((row) => row[(schema.tables.get('auth_users') as TargetTable).columns.findIndex((column) => column.name === 'id')]))
  checkAvatarInventory(manifest, manifestSha256, avatars, new Set([...userIds].map(String)))
  const seen = new Set<string>()
  for (const avatar of avatars.entries) {
    const path = join(dir, AVATARS_DIR, avatar.userId)
    if (seen.has(avatar.userId)) throw new MigrationError(`Profile picture for ${avatar.userId}: listed twice.`)
    seen.add(avatar.userId)
    if (!userIds.has(avatar.userId)) throw new MigrationError(`Profile picture for ${avatar.userId}: no such account in the bundle.`)
    if (!existsSync(path)) throw new MigrationError(`Profile picture for ${avatar.userId}: file missing.`)
    const bytes = readFileSync(path)
    if (bytes.length !== avatar.bytes || sha256Hex(bytes) !== avatar.sha256) throw new MigrationError(`Profile picture for ${avatar.userId}: does not match ${AVATARS_DIR}/${AVATAR_MANIFEST_FILE}.`)
    if (bytes.length === 0 || bytes.length > MAX_AVATAR_BYTES || sniffImageType(bytes.subarray(0, 16)) !== avatar.contentType) {
      throw new MigrationError(`Profile picture for ${avatar.userId}: not a PNG, JPEG or WebP image of at most ${MAX_AVATAR_BYTES} bytes.`)
    }
  }
  const bundle = { dir, manifest, manifestSha256, schema, rows, avatars }
  preflight(bundle)
  return bundle
}

/**
 * The picture inventory must belong to this bundle and account for exactly the
 * objects the database snapshot saw in Storage: every `<user id>/avatar` of an
 * account in the bundle is either copied (same object id, version and eTag) or
 * explicitly left out as invalid; and the folders of other accounts and
 * folders without a picture are those the snapshot implies.
 */
function checkAvatarInventory(manifest: Manifest, manifestSha256: string, avatars: AvatarManifest, userIds: ReadonlySet<string>): void {
  const name = `${AVATARS_DIR}/${AVATAR_MANIFEST_FILE}`
  const rerun = 'Delete the avatars directory and run export-avatars for this bundle again.'
  if (avatars.bundle.manifestSha256 !== manifestSha256) {
    throw new MigrationError(`${name} was written for a different database bundle (snapshot of ${avatars.bundle.sourceSnapshotAt}), not this ${MANIFEST_FILE}. ${rerun}`)
  }
  if (avatars.bucket !== manifest.storage.bucket || avatars.bucketCreatedAt !== manifest.storage.bucketCreatedAt) {
    throw new MigrationError(`${name} describes a different Storage bucket than the database snapshot. ${rerun}`)
  }
  const plan = planAvatars(manifest.storage, userIds)
  const same = (left: string[], right: string[]) => JSON.stringify([...left].sort()) === JSON.stringify([...right].sort())
  if (!same(avatars.notInBundle, plan.notInBundle) || !same(avatars.missing, plan.missing)) {
    throw new MigrationError(`${name} does not account for the snapshot's folders (accounts not in the bundle, or folders without a picture). ${rerun}`)
  }
  const expected = new Map(plan.pictures.map((picture) => [picture.userId, picture.object]))
  const accounted = new Set<string>()
  const identity = (userId: string, objectId: string, extra: { version?: string | null; eTag?: string | null; bytes?: number } = {}) => {
    const object = expected.get(userId)
    if (!object) throw new MigrationError(`Profile picture for ${userId}: the database snapshot has no such object. ${rerun}`)
    if (accounted.has(userId)) throw new MigrationError(`Profile picture for ${userId}: listed twice.`)
    accounted.add(userId)
    if (objectId !== object.id || ('version' in extra && extra.version !== object.version) || ('eTag' in extra && extra.eTag !== object.eTag)
      || (extra.bytes !== undefined && object.size !== null && extra.bytes !== object.size)) {
      throw new MigrationError(`Profile picture for ${userId}: not the object in the database snapshot (id, version, eTag or size). ${rerun}`)
    }
  }
  for (const entry of avatars.entries) identity(entry.userId, entry.objectId, { version: entry.version, eTag: entry.eTag, bytes: entry.bytes })
  for (const entry of avatars.rejected) identity(entry.userId, entry.objectId)
  const unaccounted = plan.pictures.filter((picture) => !accounted.has(picture.userId)).map((picture) => picture.userId)
  if (unaccounted.length > 0) {
    throw new MigrationError(`${name} is incomplete: ${unaccounted.length} picture(s) in the database snapshot were neither copied nor left out (user ids): ${unaccounted.join(', ')}. ${rerun}`)
  }
}

/**
 * Loads the whole bundle into a throwaway in-memory SQLite database with the
 * Worker's migrations, through the Worker's own loader and in the batches the
 * import will send, then runs the same `finish` the Worker will. Every
 * constraint (CHECK, UNIQUE, NOT NULL, foreign keys), the privileged-password
 * rule and every checksum is therefore proven before the real database is
 * touched.
 */
export function preflight(bundle: ValidatedBundle, batchBytes = DEFAULT_BATCH_BYTES, batchRows = DEFAULT_BATCH_ROWS): void {
  const db = openNodeDb()
  try {
    applyMigrations(db, migrations, () => '2000-01-01T00:00:00.000Z')
    const importId = `preflight-${bundle.manifestSha256.slice(0, 16)}`
    beginImport(db, deployedSchema(db, migrations), {
      importId, confirm: IMPORT_CONFIRMATION, expectedFingerprint: bundle.manifest.targetSchema.fingerprint, startedAt: '2000-01-01T00:00:00.000Z',
    })
    for (const entry of bundle.manifest.tables) {
      const ordered = orderSelfReferences(bundle.schema.tables.get(entry.table) as TargetTable, bundle.rows.get(entry.table) ?? [])
      for (const batch of batches(ordered, Math.min(batchBytes, MAX_BATCH_PAYLOAD_BYTES), batchRows)) importRows(db, importId, entry.table, entry.columns, batch)
    }
    finishImport(db, { importId, expected: expectedTables(bundle.manifest) })
    // The Worker computes checksums the same way; the bundle files already equal them.
    for (const entry of bundle.manifest.tables) {
      const checksum = tableChecksum(db, entry.table)
      if (checksum.sha256 !== entry.sha256) throw new MigrationError(`${entry.table}: checksum differs after loading.`)
    }
  } catch (error) {
    if (error instanceof ImportError) throw new MigrationError(`Preflight load into a throwaway database failed (${error.code}): ${error.message}`)
    throw error
  } finally {
    db.close()
  }
}

// ------------------------------------------------------------------ transport

export type Fetcher = (url: string, init: { method: string; headers: Record<string, string>; body?: string | Uint8Array; redirect: 'error' }) => Promise<Response>

export interface ImportOptions {
  apiUrl: string
  maintenanceKey: string
  fetch?: Fetcher
  /** Upper bound for one batch's JSON, in bytes. */
  batchBytes?: number
  /** Upper bound for rows per batch. */
  batchRows?: number
  /** Attempts per request for network errors, 429 and 5xx. */
  attempts?: number
  sleep?: (ms: number) => Promise<void>
  log?: (line: string) => void
  /** Replace an import of another run that is still marked in progress (that run must be dead). */
  takeover?: boolean
  /** For tests: a fixed import id. */
  importId?: string
}

export interface TableResult {
  table: string
  expectedRows: number
  importedRows: number
  checksumMatches: boolean
}

export interface AvatarCheck {
  expected: number
  stored: number
  missing: string[]
  mismatched: string[]
  stale: string[]
  unused: number
}

export interface VerifyResult {
  tables: TableResult[]
  avatars: AvatarCheck
  ok: boolean
}

export interface ImportResult extends VerifyResult {
  importId: string
  uploaded: number
  removed: number
}

class HttpFailure extends MigrationError {
  readonly status: number
  readonly code: string
  readonly details: unknown

  constructor(status: number, code: string, message: string, details: unknown) {
    super(message)
    this.status = status
    this.code = code
    this.details = details
  }
}

interface Client {
  call<T>(method: string, path: string, options?: { body?: unknown; raw?: Uint8Array; headers?: Record<string, string> }): Promise<T>
}

function client(options: ImportOptions): Client {
  const base = serviceBaseUrl(options.apiUrl, 'MIGRATION_API_URL')
  const fetcher: Fetcher = options.fetch ?? ((url, init) => fetch(url, init as RequestInit))
  const attempts = options.attempts ?? 5
  const sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)))
  return {
    async call<T>(method: string, path: string, request: { body?: unknown; raw?: Uint8Array; headers?: Record<string, string> } = {}): Promise<T> {
      const headers: Record<string, string> = {
        ...request.headers,
        'X-Maintenance-Key': options.maintenanceKey,
        'X-Maintenance-Bypass': options.maintenanceKey,
        'User-Agent': 'na-scheduleshare-migrate',
      }
      let payload: string | Uint8Array | undefined
      if (request.raw) {
        payload = request.raw
        headers['Content-Type'] = 'application/octet-stream'
      } else if (request.body !== undefined) {
        payload = JSON.stringify(request.body)
        headers['Content-Type'] = 'application/json'
      }
      let lastError: unknown = null
      for (let attempt = 1; attempt <= attempts; attempt += 1) {
        let response: Response
        try {
          // Never follow a redirect: the maintenance key must reach this host only.
          response = await fetcher(`${base}${path}`, { method, headers, body: payload, redirect: 'error' })
        } catch (error) {
          lastError = error
          if (attempt < attempts) await sleep(Math.min(30_000, 1000 * 2 ** (attempt - 1)))
          continue
        }
        if (response.status >= 300 && response.status < 400) {
          throw new MigrationError(`${method} ${path}: the server answered with a redirect (${response.status}). Point MIGRATION_API_URL at the Worker itself.`)
        }
        const text = await response.text()
        if (response.ok) return (text ? JSON.parse(text) : null) as T
        let code = 'http_error'
        let message = text.slice(0, 500)
        let details: unknown = null
        try {
          const parsed = JSON.parse(text) as { code?: unknown; message?: unknown; details?: unknown }
          if (typeof parsed.code === 'string') code = parsed.code
          if (typeof parsed.message === 'string') message = parsed.message
          details = parsed.details ?? null
        } catch {
          // Not JSON; keep the text.
        }
        const failure = new HttpFailure(response.status, code, `${method} ${path}: ${response.status} ${code}: ${message}`, details)
        if ((response.status === 429 || response.status >= 500) && attempt < attempts) {
          lastError = failure
          await sleep(Math.min(30_000, 1000 * 2 ** (attempt - 1)))
          continue
        }
        if (response.status === 404 && code === 'not_found') {
          throw new MigrationError(`${method} ${path}: 404. The import endpoints answer only while MAINTENANCE_MODE is "on" and the maintenance key is right.`)
        }
        throw failure
      }
      throw lastError instanceof MigrationError ? lastError : new MigrationError(`${method} ${path} failed after ${attempts} attempts: ${lastError instanceof Error ? lastError.message : 'no response'}`)
    },
  }
}

/** Splits rows into batches under both limits, keeping their order. */
export function batches(rows: ImportValue[][], maxBytes: number, maxRows: number): ImportValue[][][] {
  const result: ImportValue[][][] = []
  let current: ImportValue[][] = []
  let size = 2
  for (const row of rows) {
    const rowSize = Buffer.byteLength(JSON.stringify(row)) + 1
    if (current.length > 0 && (size + rowSize > maxBytes || current.length >= maxRows)) {
      result.push(current)
      current = []
      size = 2
    }
    current.push(row)
    size += rowSize
  }
  if (current.length > 0) result.push(current)
  return result
}

interface WorkerStatus {
  schema: { migrations: string[]; applied: string[]; fingerprint: string; consistent: boolean }
  import: { inProgress: boolean; importId: string | null; startedAt: string | null }
}

/** The Worker's schema must be exactly the bundle's before anything is sent. */
async function checkWorkerSchema(api: Client, bundle: ValidatedBundle): Promise<WorkerStatus> {
  const status = await api.call<WorkerStatus>('GET', '/admin/import/status')
  const expected = bundle.manifest.targetSchema
  if (!status.schema.consistent || status.schema.fingerprint !== expected.fingerprint || JSON.stringify(status.schema.migrations) !== JSON.stringify(expected.migrations)) {
    throw new MigrationError(`The Worker runs a different database schema (migrations ${status.schema.migrations.join(', ')}; applied ${status.schema.applied.join(', ')}) than the bundle was exported for. Nothing was changed. Deploy the Worker built from the same commit as these tools.`)
  }
  return status
}

interface StoredAvatar { userId: string; bytes: number; sha256: string | null }

async function storedAvatars(api: Client): Promise<{ avatars: StoredAvatar[]; unused: number }> {
  const avatars: StoredAvatar[] = []
  let unused = 0
  let cursor: string | null = null
  for (let page = 0; page < 10_000; page += 1) {
    const result: { avatars: StoredAvatar[]; unused: string[]; cursor: string | null } =
      await api.call('GET', `/admin/import/avatars${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ''}`)
    avatars.push(...result.avatars)
    unused += result.unused.length
    if (!result.cursor) return { avatars, unused }
    cursor = result.cursor
  }
  throw new MigrationError('The profile picture listing did not end.')
}

function compareAvatars(expected: AvatarEntry[], { avatars: stored, unused }: { avatars: StoredAvatar[]; unused: number }): AvatarCheck {
  const present = new Map(stored.map((avatar) => [avatar.userId, avatar]))
  const wanted = new Set(expected.map((entry) => entry.userId))
  return {
    expected: expected.length,
    stored: stored.length,
    unused,
    missing: expected.filter((entry) => !present.has(entry.userId)).map((entry) => entry.userId),
    mismatched: expected.filter((entry) => present.has(entry.userId) && (present.get(entry.userId)?.bytes !== entry.bytes || present.get(entry.userId)?.sha256 !== entry.sha256)).map((entry) => entry.userId),
    stale: stored.filter((avatar) => !wanted.has(avatar.userId)).map((avatar) => avatar.userId),
  }
}

/** Compares every table's row count and checksum, and the stored pictures, with the bundle. Read-only. */
export async function verifyImport(bundle: ValidatedBundle, options: ImportOptions): Promise<VerifyResult> {
  const api = client(options)
  const status = await checkWorkerSchema(api, bundle)
  if (status.import.inProgress) throw new MigrationError(`Import ${status.import.importId} is still in progress. Finish the import before verifying the cutover.`)
  const tables: TableResult[] = []
  for (const entry of bundle.manifest.tables) {
    const checksum = await api.call<{ rows: number; sha256: string }>('GET', `/admin/import/checksum?table=${encodeURIComponent(entry.table)}`)
    tables.push({ table: entry.table, expectedRows: entry.rows, importedRows: checksum.rows, checksumMatches: checksum.rows === entry.rows && checksum.sha256 === entry.sha256 })
  }
  const avatars = compareAvatars(expectedAvatars(bundle), await storedAvatars(api))
  const ok = tables.every((table) => table.checksumMatches) && avatars.missing.length + avatars.mismatched.length + avatars.stale.length + avatars.unused === 0
  return { tables, avatars, ok }
}

export function describeTables(results: TableResult[]): string {
  const lines = results.map((result) => `  ${result.table.padEnd(36)} expected ${String(result.expectedRows).padStart(8)}  stored ${String(result.importedRows).padStart(8)}  ${result.checksumMatches ? 'OK' : 'MISMATCH'}`)
  return lines.join('\n')
}

export function describeAvatars(check: AvatarCheck): string {
  const problems = check.missing.length + check.mismatched.length + check.stale.length + check.unused
  return `  profile pictures: ${check.expected} in the bundle, ${check.stored} stored${problems === 0 ? '  OK' : `  MISMATCH (missing ${check.missing.length}, different ${check.mismatched.length}, stale ${check.stale.length}, obsolete versions ${check.unused})`}`
}

export async function importBundle(bundle: ValidatedBundle, options: ImportOptions): Promise<ImportResult> {
  const log = options.log ?? (() => {})
  const api = client(options)
  const maxBytes = Math.min(options.batchBytes ?? DEFAULT_BATCH_BYTES, MAX_BATCH_PAYLOAD_BYTES)
  const maxRows = options.batchRows ?? DEFAULT_BATCH_ROWS
  const importId = options.importId ?? `bundle-${bundle.manifestSha256.slice(0, 16)}-${randomBytes(6).toString('hex')}`

  const status = await checkWorkerSchema(api, bundle)
  if (status.import.inProgress && !options.takeover) {
    throw new MigrationError(`Import ${status.import.importId} (started ${status.import.startedAt}) is still in progress on the Worker. Nothing was changed. If no other import is running, rerun with --takeover.`)
  }
  const begun = await api.call<{ tables: string[]; replacedImportId: string | null }>('POST', '/admin/import/begin', {
    body: { importId, confirm: IMPORT_CONFIRMATION, expectedFingerprint: bundle.manifest.targetSchema.fingerprint, takeover: options.takeover === true },
  })
  if (JSON.stringify(begun.tables) !== JSON.stringify(bundle.manifest.loadOrder)) {
    throw new MigrationError(`The Worker's tables differ from the bundle's (Worker: ${begun.tables.length} tables). Deploy the Worker built from the same commit as these tools.`)
  }
  log(`Began import ${importId}${begun.replacedImportId ? ` (replacing ${begun.replacedImportId})` : ''}; the target database is now empty.`)

  for (const table of bundle.manifest.loadOrder) {
    const entry = bundle.manifest.tables.find((candidate) => candidate.table === table)
    if (!entry || entry.rows === 0) continue
    const ordered = orderSelfReferences(bundle.schema.tables.get(table) as TargetTable, bundle.rows.get(table) ?? [])
    let sent = 0
    for (const batch of batches(ordered, maxBytes, maxRows)) {
      const result = await api.call<{ inserted: number; skipped: number }>('POST', '/admin/import/rows', { body: { importId, table, columns: entry.columns, rows: batch } })
      if (result.inserted + result.skipped !== batch.length) throw new MigrationError(`${table}: the Worker accounted for ${result.inserted + result.skipped} of ${batch.length} rows in a batch.`)
      sent += batch.length
    }
    log(`  ${table}: ${sent} rows sent`)
  }

  // Profile pictures: make R2 equal to the bundle.
  const wanted = expectedAvatars(bundle)
  const before = compareAvatars(wanted, await storedAvatars(api))
  let removed = 0
  for (const userId of before.stale) {
    await api.call('DELETE', `/admin/import/avatar/${userId}`, { headers: { 'X-Import-Id': importId } })
    removed += 1
  }
  let uploaded = 0
  const upload = new Set([...before.missing, ...before.mismatched])
  for (const avatar of wanted.filter((entry) => upload.has(entry.userId))) {
    const bytes = new Uint8Array(readFileSync(join(bundle.dir, AVATARS_DIR, avatar.userId)))
    const stored = await api.call<{ bytes: number; sha256: string }>('PUT', `/admin/import/avatar/${avatar.userId}`, {
      raw: bytes,
      headers: { 'X-Import-Id': importId, 'X-Content-SHA256': avatar.sha256 },
    })
    if (stored.bytes !== avatar.bytes || stored.sha256 !== avatar.sha256) throw new MigrationError(`Profile picture for ${avatar.userId}: the Worker stored different bytes.`)
    uploaded += 1
  }
  log(`Profile pictures: ${uploaded} uploaded, ${removed} removed (not in the bundle), ${wanted.length - uploaded} already stored.`)

  const finished = await api.call<{ finished: boolean }>('POST', '/admin/import/finish', {
    body: { importId, expected: expectedTables(bundle.manifest), avatars: wanted.map((entry) => ({ userId: entry.userId, bytes: entry.bytes, sha256: entry.sha256 })) },
  })
  log(`Finished: ${finished.finished ? 'the Worker verified every table and picture and left import mode' : 'already finished earlier; verified again'}.`)

  const verified = await verifyImport(bundle, options)
  return { ...verified, importId, uploaded, removed }
}

import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { ImportValue } from '../../src/admin/import'
import { BOOTSTRAP_SUPER_ADMIN_EMAIL } from '../../src/core/guards'
import { convertAuth, type AuthConversion, type SourceAuthUser, type SourceIdentity } from './auth'
import {
  BUNDLE_FORMAT,
  BUNDLE_FORMAT_VERSION,
  danglingReferences,
  describeKey,
  loadTargetSchema,
  MANIFEST_FILE,
  MigrationError,
  PROFILE_PICTURE_BUCKET,
  REPORT_FILE,
  serializeTable,
  sha256Hex,
  TABLES_DIR,
  tableFile,
  TOOL_VERSION,
  type Manifest,
  type ManifestTable,
  type MigrationReport,
  type StorageInventory,
  type StorageObjectRecord,
  type TargetSchema,
  type TargetTable,
} from './bundle'
import { converterFor, convertValue, selectExpression, targetTypeOf, type ConversionStats, type SourceColumn } from './convert'

/**
 * Exports the Supabase database into a migration bundle (see bundle.ts).
 *
 * Reads every table in ONE read-only REPEATABLE READ transaction, so the
 * bundle is a consistent snapshot even if something still writes. Fails,
 * never skips, on: a source table it does not know, a target table without a
 * source (except the explicit list below), a column that differs, a type or
 * value it cannot represent, duplicate keys, and references that would not
 * resolve in the new database.
 */

/** Anything with a Postgres `query`: a `pg` Client in production, PGlite in tests. */
export interface SourceClient {
  query(text: string, params?: unknown[]): Promise<{ rows: unknown[] }>
}

/** Target tables that start empty, and why. */
export const TARGET_ONLY_TABLES: Readonly<Record<string, string>> = {
  auth_sessions: 'sessions are not migrated; everyone signs in again',
  auth_tokens: 'reset links and sign-in states are not migrated',
  auth_rate_limits: 'rate-limit windows are not migrated',
}

/** Source tables of the public/private schemas that are deliberately not migrated, and why. Currently none. */
export const SOURCE_ONLY_TABLES: Readonly<Record<string, string>> = {}

/** Target tables filled from Supabase Auth rather than a public/private table of the same name. */
const AUTH_SOURCES: Readonly<Record<string, string>> = {
  auth_users: 'auth.users',
  auth_identities: 'auth.identities',
}

const APP_SCHEMAS = ['public', 'private'] as const
const BCRYPT_HASH = /\$2[abxy]\$\d{2}\$[./A-Za-z0-9]{53}/

export interface ExportOptions {
  /** Leave out accounts whose address the new system refuses, and everything that references them. */
  excludeUnsupportedEmails?: boolean
  /** For tests: a fixed creation time. */
  now?: () => Date
}

export interface ExportResult {
  manifest: Manifest
  report: MigrationReport
}

function quoteIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`
}

function stringOrNull(value: unknown): string | null {
  if (value === null || value === undefined) return null
  if (typeof value !== 'string') throw new MigrationError('The source returned a non-text value where text was selected.')
  return value
}

async function rowsOf<T>(client: SourceClient, text: string, params: unknown[] = []): Promise<T[]> {
  return (await client.query(text, params)).rows as T[]
}

async function sourceColumns(client: SourceClient, qualified: string): Promise<SourceColumn[]> {
  const rows = await rowsOf<{ name: string; type: string; typtype: string; category: string; generated: string }>(client,
    `select a.attname as name, format_type(a.atttypid, a.atttypmod) as type, t.typtype::text as typtype,
            t.typcategory::text as category, a.attgenerated::text as generated
     from pg_attribute a join pg_type t on t.oid = a.atttypid
     where a.attrelid = $1::regclass and a.attnum > 0 and not a.attisdropped
     order by a.attnum`, [qualified])
  return rows.map((row) => ({ name: row.name, type: row.type, typtype: row.typtype, category: row.category }))
}

async function relationExists(client: SourceClient, qualified: string): Promise<boolean> {
  const rows = await rowsOf<{ present: string | null }>(client, `select to_regclass($1)::text as present`, [qualified])
  return rows.length > 0 && rows[0].present !== null
}

/**
 * The profile-picture objects of the snapshot, read from `storage.objects` in
 * the same transaction as the tables. `export-avatars` later copies exactly
 * these objects from the Storage API and refuses a bucket that differs: a
 * different project, or pictures changed after the snapshot.
 */
async function exportStorageInventory(client: SourceClient): Promise<StorageInventory> {
  for (const qualified of ['storage.buckets', 'storage.objects']) {
    if (!(await relationExists(client, qualified))) throw new MigrationError(`The source has no ${qualified}; profile pictures cannot be inventoried.`)
  }
  const buckets = await rowsOf<{ created_at: string | null }>(client, 'select created_at::text as created_at from storage.buckets where id = $1', [PROFILE_PICTURE_BUCKET])
  if (buckets.length !== 1) throw new MigrationError(`The source has no ${PROFILE_PICTURE_BUCKET} bucket in storage.buckets.`)
  const bucketCreatedAt = convertValue('timestamptz', buckets[0].created_at, `storage.buckets ${PROFILE_PICTURE_BUCKET}.created_at`, { timestampsTruncated: 0 })
  if (typeof bucketCreatedAt !== 'string') throw new MigrationError(`storage.buckets ${PROFILE_PICTURE_BUCKET} has no created_at.`)
  const columns = new Set((await sourceColumns(client, 'storage.objects')).map((column) => column.name))
  const optional = (column: string, expression: string) => (columns.has(column) ? expression : 'null::text')
  const raw = await rowsOf<{ id: string | null; name: string | null; version: string | null; etag: string | null; size: string | null; mimetype: string | null; updated_at: string | null }>(client,
    `select o.id::text as id, o.name::text as name, ${optional('version', 'o.version::text')} as version,
            ${optional('metadata', `o.metadata->>'eTag'`)} as etag, ${optional('metadata', `o.metadata->>'size'`)} as size,
            ${optional('metadata', `o.metadata->>'mimetype'`)} as mimetype, ${optional('updated_at', 'o.updated_at::text')} as updated_at
     from storage.objects o where o.bucket_id = $1`, [PROFILE_PICTURE_BUCKET])
  const objects = raw.map((row): StorageObjectRecord => {
    if (!row.id || !row.name) throw new MigrationError(`storage.objects has a ${PROFILE_PICTURE_BUCKET} object without an id or name.`)
    if (row.size !== null && !/^\d{1,15}$/.test(row.size)) throw new MigrationError(`storage.objects ${row.id}: metadata.size is not a byte count.`)
    const updatedAt = convertValue('timestamptz', row.updated_at, `storage.objects ${row.id}.updated_at`, { timestampsTruncated: 0 })
    return {
      name: row.name,
      id: row.id,
      version: row.version,
      eTag: row.etag,
      size: row.size === null ? null : Number(row.size),
      mimetype: row.mimetype,
      updatedAt: typeof updatedAt === 'string' ? updatedAt : null,
    }
  })
  objects.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0))
  for (let index = 1; index < objects.length; index += 1) {
    if (objects[index - 1].name === objects[index].name) throw new MigrationError(`storage.objects lists ${PROFILE_PICTURE_BUCKET} object ${objects[index].id} twice under one name.`)
  }
  return { bucket: PROFILE_PICTURE_BUCKET, bucketCreatedAt, objects }
}

/** Reads one public/private table and converts it to target rows in canonical column order. */
async function exportAppTable(client: SourceClient, target: TargetTable, qualified: string, stats: ConversionStats): Promise<ImportValue[][]> {
  const columns = await sourceColumns(client, qualified)
  const sourceNames = new Set(columns.map((column) => column.name))
  const targetNames = new Set(target.columns.map((column) => column.name))
  const extra = [...sourceNames].filter((name) => !targetNames.has(name))
  const missing = [...targetNames].filter((name) => !sourceNames.has(name))
  if (extra.length > 0 || missing.length > 0) {
    throw new MigrationError(`${qualified}: columns differ from the target table ${target.name}${extra.length ? `; only in the source: ${extra.join(', ')}` : ''}${missing.length ? `; only in the target: ${missing.join(', ')}` : ''}.`)
  }
  const plan = target.columns.map((targetColumn) => {
    const column = columns.find((candidate) => candidate.name === targetColumn.name) as SourceColumn
    const kind = converterFor(column)
    if (!kind) throw new MigrationError(`${qualified}.${column.name}: the source type ${column.type} is not supported.`)
    if (targetTypeOf(kind) !== targetColumn.type) {
      throw new MigrationError(`${qualified}.${column.name}: ${column.type} converts to ${targetTypeOf(kind)}, but ${target.name}.${column.name} is ${targetColumn.type}.`)
    }
    return { column, kind, target: targetColumn }
  })
  const select = plan.map((step, index) => `${selectExpression(step.column, quoteIdent(step.column.name))} as c${index}`).join(', ')
  const [schema, table] = qualified.split('.')
  const raw = await rowsOf<Record<string, unknown>>(client, `select ${select} from ${quoteIdent(schema)}.${quoteIdent(table)}`)
  const pkPositions = target.primaryKey.map((column) => target.columns.findIndex((candidate) => candidate.name === column))
  return raw.map((record) => {
    const texts = plan.map((_, index) => stringOrNull(record[`c${index}`]))
    const keyText = describeKey(target.primaryKey, pkPositions.map((position) => texts[position]))
    return plan.map((step, index) => {
      const where = `${qualified} ${keyText}.${step.column.name}`
      const value = convertValue(step.kind, texts[index], where, stats)
      if (value === null && step.target.notNull) throw new MigrationError(`${where}: NULL, but the target column is NOT NULL.`)
      return value
    })
  })
}

/**
 * Leaves out excluded accounts the way deleting them would: rows that
 * reference them with ON DELETE CASCADE are dropped (recursively), SET NULL
 * references are cleared, and any other reference stops the export.
 */
function applyExclusions(schema: TargetSchema, rowsByTable: Map<string, ImportValue[][]>, excludedUsers: string[], report: MigrationReport): void {
  if (excludedUsers.length === 0) return
  const pending: { table: string; rows: ImportValue[][] }[] = [{ table: 'auth_users', rows: excludedUsers.map((id) => {
    const users = schema.tables.get('auth_users') as TargetTable
    return users.columns.map((column) => (column.name === 'id' ? id : null))
  }) }]
  while (pending.length > 0) {
    const { table: parentName, rows: removed } = pending.shift() as { table: string; rows: ImportValue[][] }
    const parent = schema.tables.get(parentName) as TargetTable
    for (const childName of schema.loadOrder) {
      const child = schema.tables.get(childName) as TargetTable
      for (const key of child.foreignKeys.filter((candidate) => candidate.parent === parentName)) {
        const toIndex = key.to.map((column) => parent.columns.findIndex((candidate) => candidate.name === column))
        const gone = new Set(removed.map((row) => JSON.stringify(toIndex.map((position) => row[position]))))
        const fromIndex = key.from.map((column) => child.columns.findIndex((candidate) => candidate.name === column))
        const childRows = rowsByTable.get(childName) ?? []
        const hits = childRows.filter((row) => gone.has(JSON.stringify(fromIndex.map((position) => row[position]))))
        if (hits.length === 0) continue
        const action = key.onDelete.toUpperCase()
        if (action === 'CASCADE') {
          rowsByTable.set(childName, childRows.filter((row) => !hits.includes(row)))
          report.droppedRows[childName] = (report.droppedRows[childName] ?? 0) + hits.length
          pending.push({ table: childName, rows: hits })
        } else if (action === 'SET NULL') {
          for (const position of fromIndex) {
            const column = child.columns[position]
            if (column.notNull) throw new MigrationError(`${childName}.${column.name} references an excluded account but cannot be NULL.`)
          }
          for (const row of hits) for (const position of fromIndex) row[position] = null
          const label = `${childName}.${key.from.join('+')}`
          report.nulledReferences[label] = (report.nulledReferences[label] ?? 0) + hits.length
        } else {
          throw new MigrationError(`${childName}.${key.from.join('+')} references an excluded account with ON DELETE ${action}; the export cannot leave it out.`)
        }
      }
    }
  }
}

/**
 * Supabase never confirmed addresses, so a password on an account nobody
 * proved the mailbox of may belong to whoever registered the address first.
 * For an account that can administer the site (an administrator role, a
 * granted super administrator, or the bootstrap address) such a password is
 * not carried over: the owner signs in with Google or resets the password by
 * email, which proves the mailbox. The Worker refuses a bundle that keeps one
 * (`privilegedUnprovenPasswords` in src/admin/import.ts).
 */
function resetPrivilegedUnprovenPasswords(auth: AuthConversion, rowsByTable: Map<string, ImportValue[][]>, schema: TargetSchema): void {
  const privileged = new Set<string>()
  for (const table of ['user_roles', 'super_admins']) {
    const position = (schema.tables.get(table) as TargetTable).columns.findIndex((column) => column.name === 'user_id')
    for (const row of rowsByTable.get(table) ?? []) privileged.add(String(row[position]))
  }
  for (const user of auth.users) {
    if (user.password_verifier === null || user.email_verified_at !== null) continue
    if (!privileged.has(user.id) && user.email_normalized !== BOOTSTRAP_SUPER_ADMIN_EMAIL) continue
    user.password_salt = null
    user.password_verifier = null
    auth.passwordsMigrated -= 1
    auth.mustResetPassword.push({ userId: user.id, reason: 'privileged_unproven_email', hasGoogleIdentity: auth.identities.some((identity) => identity.user_id === user.id) })
  }
}

function assertNoPasswordHashes(rowsByTable: Map<string, ImportValue[][]>): void {
  for (const [table, rows] of rowsByTable) {
    for (const row of rows) {
      if (row.some((value) => typeof value === 'string' && BCRYPT_HASH.test(value))) {
        throw new MigrationError(`${table}: a value looks like a bcrypt password hash. Hashes must never be written to the bundle.`)
      }
    }
  }
}

function prepareOutput(outDir: string): void {
  if (existsSync(outDir) && readdirSync(outDir).length > 0) {
    throw new MigrationError(`${outDir} is not empty. Choose a new directory; a bundle is never written over another.`)
  }
  mkdirSync(join(outDir, TABLES_DIR), { recursive: true })
}

/** Exports the source into `outDir`. The manifest is written last, so a directory without one is incomplete. */
export async function exportBundle(client: SourceClient, outDir: string, options: ExportOptions = {}): Promise<ExportResult> {
  const schema = loadTargetSchema()
  const stats: ConversionStats = { timestampsTruncated: 0 }
  const rowsByTable = new Map<string, ImportValue[][]>()
  const sources = new Map<string, string | null>()
  let snapshotAt: string
  let report: MigrationReport
  let storage: StorageInventory

  await client.query('begin isolation level repeatable read read only')
  try {
    await client.query(`set local timezone to 'UTC'`)
    await client.query(`set local datestyle to 'ISO, YMD'`)
    await client.query(`set local intervalstyle to 'postgres'`)
    const now = await rowsOf<{ now: string }>(client, 'select now()::text as now')
    snapshotAt = convertValue('timestamptz', now[0].now, 'snapshot time', { timestampsTruncated: 0 }) as string

    // Which tables exist in the source.
    const sourceTables = await rowsOf<{ qualified: string; table_name: string }>(client,
      `select n.nspname || '.' || c.relname as qualified, c.relname as table_name
       from pg_class c join pg_namespace n on n.oid = c.relnamespace
       where c.relkind in ('r', 'p') and not c.relispartition and n.nspname = any($1::text[])
       order by 1`, [APP_SCHEMAS])
    const unknownSource = sourceTables.filter((row) => !schema.tables.has(row.table_name) && !(row.qualified in SOURCE_ONLY_TABLES))
    if (unknownSource.length > 0) {
      throw new MigrationError(`The source has tables the target does not know: ${unknownSource.map((row) => row.qualified).join(', ')}. Add them to the target schema or to SOURCE_ONLY_TABLES with a reason.`)
    }

    for (const table of schema.loadOrder) {
      if (table in AUTH_SOURCES) continue
      if (table in TARGET_ONLY_TABLES) {
        rowsByTable.set(table, [])
        sources.set(table, null)
        continue
      }
      const candidates = sourceTables.filter((row) => row.table_name === table)
      if (candidates.length === 0) throw new MigrationError(`The target table ${table} has no source table in ${APP_SCHEMAS.join('/')}.`)
      if (candidates.length > 1) throw new MigrationError(`The target table ${table} matches several source tables: ${candidates.map((row) => row.qualified).join(', ')}.`)
      rowsByTable.set(table, await exportAppTable(client, schema.tables.get(table) as TargetTable, candidates[0].qualified, stats))
      sources.set(table, candidates[0].qualified)
    }

    // Accounts.
    for (const qualified of Object.values(AUTH_SOURCES)) {
      if (!(await relationExists(client, qualified))) throw new MigrationError(`The source has no ${qualified}.`)
    }
    const userColumns = new Set((await sourceColumns(client, 'auth.users')).map((column) => column.name))
    if (userColumns.has('deleted_at')) {
      const softDeleted = await rowsOf<{ id: string }>(client, 'select id::text as id from auth.users where deleted_at is not null order by id')
      if (softDeleted.length > 0) throw new MigrationError(`auth.users has soft-deleted accounts, which cannot be represented: ${softDeleted.map((row) => row.id).join(', ')}.`)
    }
    const users = await rowsOf<SourceAuthUser>(client,
      `select id::text as id, email::text as email, encrypted_password::text as encrypted_password,
              raw_user_meta_data::text as raw_user_meta_data, created_at::text as created_at,
              updated_at::text as updated_at, last_sign_in_at::text as last_sign_in_at
       from auth.users order by id`)
    const identities = await rowsOf<SourceIdentity>(client,
      `select id::text as id, user_id::text as user_id, provider::text as provider, provider_id::text as provider_id,
              identity_data::text as identity_data, created_at::text as created_at, last_sign_in_at::text as last_sign_in_at
       from auth.identities order by id`)
    const auth = convertAuth(users, identities, stats)
    // The source rows held the old hashes; drop them as soon as they are converted.
    for (const user of users) user.encrypted_password = null

    if (auth.unsupportedEmails.length > 0 && !options.excludeUnsupportedEmails) {
      throw new MigrationError(`${auth.unsupportedEmails.length} account(s) have an address the new system refuses (user ids): ${auth.unsupportedEmails.join(', ')}. Fix the addresses in Supabase, or pass --exclude-unsupported-emails to leave these accounts and everything that references them out.`)
    }
    // A Supabase Auth ban has no equivalent here (it would silently end); refuse rather than drop it.
    if (userColumns.has('banned_until')) {
      const banned = (await rowsOf<{ id: string }>(client, 'select id::text as id from auth.users where banned_until is not null and banned_until > now() order by id'))
        .map((row) => row.id)
        .filter((id) => !auth.unsupportedEmails.includes(id))
      if (banned.length > 0) {
        throw new MigrationError(`${banned.length} account(s) are banned in Supabase Auth (user ids): ${banned.join(', ')}. Bans do not carry over. Suspend these accounts in the site's admin page (suspensions do carry over), lift the Supabase ban, and export again.`)
      }
    }
    resetPrivilegedUnprovenPasswords(auth, rowsByTable, schema)
    const authUsers = schema.tables.get('auth_users') as TargetTable
    const authIdentities = schema.tables.get('auth_identities') as TargetTable
    rowsByTable.set('auth_users', auth.users.map((row) => authUsers.columns.map((column) => row[column.name as keyof typeof row])))
    rowsByTable.set('auth_identities', auth.identities.map((row) => authIdentities.columns.map((column) => row[column.name as keyof typeof row])))
    sources.set('auth_users', AUTH_SOURCES.auth_users)
    sources.set('auth_identities', AUTH_SOURCES.auth_identities)

    // Profile pictures: which objects this snapshot expects Storage to hold.
    storage = await exportStorageInventory(client)

    report = {
      users: auth.users.length,
      excludedUsers: auth.unsupportedEmails,
      mustResetPassword: auth.mustResetPassword,
      passwordsMigrated: auth.passwordsMigrated,
      emailVerifiedByGoogle: auth.emailVerifiedByGoogle,
      googleIdentities: auth.identities.length,
      otherIdentities: auth.otherIdentities,
      droppedRows: {},
      nulledReferences: {},
      timestampsTruncated: 0,
      emptyTargetTables: { ...TARGET_ONLY_TABLES },
    }
  } finally {
    // Read-only: nothing to keep either way.
    await client.query('rollback')
  }

  applyExclusions(schema, rowsByTable, report.excludedUsers, report)
  report.timestampsTruncated = stats.timestampsTruncated
  report.mustResetPassword = report.mustResetPassword.filter((entry) => !report.excludedUsers.includes(entry.userId))

  const dangling = danglingReferences(schema, rowsByTable)
  if (dangling.total > 0) {
    throw new MigrationError(`${dangling.total} reference(s) would not resolve in the new database:\n${dangling.lines.join('\n')}`)
  }
  assertNoPasswordHashes(rowsByTable)

  prepareOutput(outDir)
  const tables: ManifestTable[] = []
  for (const table of schema.loadOrder) {
    const target = schema.tables.get(table) as TargetTable
    const { text, rows } = serializeTable(target, rowsByTable.get(table) ?? [])
    const file = tableFile(table)
    const bytes = Buffer.from(text, 'utf8')
    writeFileSync(join(outDir, file), bytes)
    tables.push({
      table,
      file,
      source: sources.get(table) ?? null,
      columns: target.columns.map((column) => column.name),
      primaryKey: target.primaryKey,
      rows,
      bytes: bytes.length,
      sha256: sha256Hex(bytes),
    })
  }
  const reportText = `${JSON.stringify(report, null, 2)}\n`
  writeFileSync(join(outDir, REPORT_FILE), reportText)
  const manifest: Manifest = {
    format: BUNDLE_FORMAT,
    formatVersion: BUNDLE_FORMAT_VERSION,
    toolVersion: TOOL_VERSION,
    createdAt: (options.now ?? (() => new Date()))().toISOString(),
    sourceSnapshotAt: snapshotAt,
    targetSchema: { migrations: schema.migrationIds, fingerprint: schema.fingerprint },
    loadOrder: schema.loadOrder,
    tables,
    report: { file: REPORT_FILE, sha256: sha256Hex(reportText) },
    storage,
  }
  writeFileSync(join(outDir, MANIFEST_FILE), `${JSON.stringify(manifest, null, 2)}\n`)
  return { manifest, report }
}

/** A short summary for the terminal: counts and ids only. */
export function describeExport(result: ExportResult): string {
  const { manifest, report } = result
  const lines = [
    `Snapshot of ${manifest.sourceSnapshotAt}, ${manifest.tables.length} tables, ${manifest.tables.reduce((sum, table) => sum + table.rows, 0)} rows.`,
    ...manifest.tables.map((table) => `  ${table.table.padEnd(36)} ${String(table.rows).padStart(8)}  ${table.source ?? '(starts empty)'}`),
    `Accounts: ${report.users}; passwords kept: ${report.passwordsMigrated}; email proven by Google: ${report.emailVerifiedByGoogle}; Google identities: ${report.googleIdentities}.`,
    `Must reset password: ${report.mustResetPassword.length} (ids in ${REPORT_FILE}).`,
    `Other sign-in providers not migrated: ${JSON.stringify(report.otherIdentities)}.`,
    `Timestamps cut from microseconds to milliseconds: ${report.timestampsTruncated}.`,
    `Objects in the ${manifest.storage.bucket} bucket at the snapshot: ${manifest.storage.objects.length}. Run export-avatars next, with this project's SUPABASE_URL.`,
  ]
  if (report.excludedUsers.length > 0) {
    lines.push(`Excluded accounts: ${report.excludedUsers.join(', ')}`)
    lines.push(`Rows dropped with them: ${JSON.stringify(report.droppedRows)}; references cleared: ${JSON.stringify(report.nulledReferences)}.`)
  }
  return lines.join('\n')
}

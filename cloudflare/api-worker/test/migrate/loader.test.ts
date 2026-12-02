import { createHash } from 'node:crypto'
import { afterEach, describe, expect, test } from 'vitest'
import {
  beginImport,
  canonicalColumns,
  canonicalLine,
  compareKeyValues,
  deployedSchema,
  finishImport,
  ImportError,
  importRows,
  importStatus,
  IMPORT_CONFIRMATION,
  isImportOperation,
  loadOrder,
  primaryKey,
  tableChecksum,
  tableColumns,
  foreignKeys,
  type ExpectedTables,
  type ImportValue,
} from '../../src/admin/import'
import { Backend } from '../../src/backend'
import { applyMigrations } from '../../src/db/migrate'
import { migrations } from '../../src/db/migrations'
import { openNodeDb, type NodeDb } from '../support/nodeDb'
import { newPassword } from '../support/passwords'
import { handleAdminImport } from '../../src/routes/adminImport'
import { createWorkerHarness } from '../functions/support'
import { getPlatformProxy } from 'wrangler'
import { putNewPicture } from '../../src/routes/avatars'

/**
 * The loader that runs inside the Durable Object (src/admin/import.ts), on
 * the same SQLite schema. The source rows come from a database the real
 * backend wrote (sign-ups), so every value is one the schema accepts.
 */

interface TableData { table: string; columns: string[]; rows: ImportValue[][] }

const open: NodeDb[] = []
afterEach(() => {
  while (open.length > 0) open.pop()?.close()
})

function freshDb(): NodeDb {
  const db = openNodeDb()
  applyMigrations(db, migrations)
  open.push(db)
  return db
}

/** A database with two accounts (one administrator) written by the real backend. */
function sourceDb(): NodeDb {
  const db = freshDb()
  const backend = new Backend(db, { hashKey: 'loader-test' })
  for (const email of ['ana@school.example', 'bo@school.example']) {
    const result = backend.signUp({ email, ip: '203.0.113.9', password: newPassword('Loader-Pass-1!') })
    if (!result.ok) throw new Error(`sign-up failed: ${result.reason}`)
  }
  return db
}

/** Every table in canonical form, the way the exporter writes a bundle, plus the manifest's expectations. */
function snapshot(db: NodeDb): { tables: TableData[]; expected: ExpectedTables } {
  const tables: TableData[] = []
  const expected: ExpectedTables = {}
  for (const table of loadOrder(db)) {
    const info = tableColumns(db, table)
    const columns = canonicalColumns(info.map((column) => column.name))
    const pk = primaryKey(info).map((column) => columns.indexOf(column))
    const rows = db.all<Record<string, ImportValue>>(`SELECT ${columns.map((column) => `"${column}"`).join(', ')} FROM "${table}"`)
      .map((row) => columns.map((column) => row[column]))
      .sort((left, right) => compareKeyValues(pk.map((position) => left[position]), pk.map((position) => right[position])))
    const text = rows.map((row) => canonicalLine(row)).join('')
    tables.push({ table, columns, rows })
    expected[table] = { rows: rows.length, sha256: createHash('sha256').update(text).digest('hex') }
  }
  return { tables, expected }
}

const FINGERPRINT = deployedSchema(freshDbForFingerprint(), migrations).fingerprint
function freshDbForFingerprint(): NodeDb {
  const db = openNodeDb()
  applyMigrations(db, migrations)
  return db
}

function begin(db: NodeDb, importId: string, extra: { takeover?: boolean; expectedFingerprint?: string; confirm?: string } = {}) {
  return beginImport(db, deployedSchema(db, migrations), {
    importId,
    confirm: extra.confirm ?? IMPORT_CONFIRMATION,
    expectedFingerprint: extra.expectedFingerprint ?? FINGERPRINT,
    takeover: extra.takeover,
    startedAt: '2026-12-01T12:00:00.000Z',
  })
}

function loadAll(db: NodeDb, importId: string, tables: TableData[], batchRows = 2): void {
  for (const data of tables) {
    for (let start = 0; start < data.rows.length; start += batchRows) importRows(db, importId, data.table, data.columns, data.rows.slice(start, start + batchRows))
  }
}

function importErrorOf(work: () => unknown): ImportError {
  try {
    work()
  } catch (error) {
    if (error instanceof ImportError) return error
    throw error
  }
  throw new Error('expected an ImportError')
}

function count(db: NodeDb, table: string): number {
  return Number(db.value(`SELECT count(*) FROM "${table}"`))
}

const RUN = 'bundle-test-run-0001'
const OTHER = 'bundle-test-run-0002'

test('takeover finishes immediately and a delayed R2 PUT cannot land after its receipt', async () => {
  const proxy = await getPlatformProxy<{ AVATARS: R2Bucket }>({
    configPath: 'cloudflare/api-worker/wrangler.toml', environment: 'staging', persist: false,
  })
  try {
    const harness = createWorkerHarness({ AVATARS: proxy.env.AVATARS, MAINTENANCE_MODE: 'on', MAINTENANCE_KEY: 'test-key' })
    open.push(harness.db)
    begin(harness.db, RUN)
    loadAll(harness.db, RUN, snapshot(sourceDb()).tables)
    const userId = harness.db.value<string>('SELECT id FROM profiles LIMIT 1')!
    const first = harness.backend.dataImportStartPicture(RUN, userId)
    if (!first.ok) throw new Error(first.error.message)
    begin(harness.db, OTHER, { takeover: true })
    const url = new URL('https://api.example/admin/import/finish')
    const finish = new Request(url, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Maintenance-Key': 'test-key' },
      body: JSON.stringify({ importId: OTHER, expected: snapshot(harness.db).expected, avatars: [] }),
    })
    expect((await handleAdminImport(finish, harness.env, url))?.status).toBe(200)
    expect(harness.backend.dataImportReceipt().ready).toBe(true)
    const { key } = first.value
    expect(await putNewPicture(proxy.env.AVATARS, key, new Uint8Array([42]).buffer, {})).toBeNull()
    expect((await proxy.env.AVATARS.head(key))?.size).toBe(0)
  } finally {
    await proxy.dispose()
  }
})

test('finish retries a failed physical deletion and removes an interrupted upload before issuing a receipt', async () => {
  const harness = createWorkerHarness({ MAINTENANCE_MODE: 'on', MAINTENANCE_KEY: 'test-key' })
  open.push(harness.db)
  begin(harness.db, RUN)
  const userId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
  const old = `${userId}/avatar`
  harness.bucket.seed(old)
  harness.bucket.seed(`${userId}/pictures/${crypto.randomUUID()}`)
  const request = (method: string, path: string, body?: unknown) => {
    const url = new URL(`https://api.example/admin/import/${path}`)
    return handleAdminImport(new Request(url, {
      method, headers: { 'Content-Type': 'application/json', 'X-Maintenance-Key': 'test-key', 'X-Import-Id': RUN },
      body: body === undefined ? undefined : JSON.stringify(body),
    }), harness.env, url)
  }
  harness.bucket.failing.add('delete')
  await expect(request('DELETE', `avatar/${userId}`)).rejects.toThrow('R2 delete failed')
  const body = { importId: RUN, expected: snapshot(harness.db).expected, avatars: [] }
  await expect(request('POST', 'finish', body)).rejects.toThrow('R2 delete failed')
  expect(harness.backend.dataImportReceipt().ready).toBe(false)
  expect(harness.bucket.objects.has(old)).toBe(true)
  harness.bucket.failing.clear()
  expect((await request('POST', 'finish', body))?.status).toBe(200)
  expect(harness.bucket.objects.size).toBe(0)
  expect(harness.backend.dataImportReceipt().ready).toBe(true)
})

describe('begin', () => {
  test('refuses without the confirmation phrase, with a malformed id or for another schema, and deletes nothing', () => {
    const db = freshDb()
    const seeded = count(db, 'course_names')
    expect(seeded).toBeGreaterThan(0)
    expect(importErrorOf(() => begin(db, RUN, { confirm: 'yes' })).code).toBe('confirmation_required')
    expect(importErrorOf(() => begin(db, 'short')).code).toBe('invalid_import_id')
    const mismatch = importErrorOf(() => begin(db, RUN, { expectedFingerprint: '0'.repeat(64) }))
    expect(mismatch.code).toBe('schema_mismatch')
    expect(mismatch.message).toContain('Nothing was deleted')
    expect(count(db, 'course_names')).toBe(seeded)
    expect(importStatus(db).inProgress).toBe(false)
  })

  test('refuses a schema whose applied migrations differ from the code', () => {
    const db = freshDb()
    db.run(`INSERT INTO schema_migrations (id, applied_at) VALUES ('9999_extra', '2026-01-01T00:00:00.000Z')`)
    expect(deployedSchema(db, migrations).consistent).toBe(false)
    expect(importErrorOf(() => begin(db, RUN)).code).toBe('schema_mismatch')
  })

  test('empties every table, seeded rows included, and lists tables parents first', () => {
    const db = freshDb()
    const result = begin(db, RUN)
    expect(result.deleted.course_names).toBeGreaterThan(0)
    for (const table of result.tables) expect(count(db, table)).toBe(0)
    for (const table of result.tables) {
      for (const key of foreignKeys(db, table)) {
        if (key.parent !== table) expect(result.tables.indexOf(key.parent)).toBeLessThan(result.tables.indexOf(table))
      }
    }
    expect(importStatus(db)).toEqual({ inProgress: true, importId: RUN, startedAt: '2026-12-01T12:00:00.000Z' })
  })

  test('a repeated begin preserves progress and a takeover permanently supersedes the abandoned run', () => {
    const { tables } = snapshot(sourceDb())
    const db = freshDb()
    begin(db, RUN)
    loadAll(db, RUN, tables)
    const loaded = count(db, 'auth_users')
    expect(loaded).toBe(2)

    const refused = importErrorOf(() => begin(db, OTHER))
    expect(refused.code).toBe('import_in_progress')
    expect(count(db, 'auth_users')).toBe(loaded)

    // A begin re-sent after a lost response can arrive after rows have loaded.
    expect(begin(db, RUN).replacedImportId).toBeNull()
    expect(count(db, 'auth_users')).toBe(loaded)

    loadAll(db, RUN, tables)
    const takeover = begin(db, OTHER, { takeover: true })
    expect(takeover.replacedImportId).toBe(RUN)
    expect(count(db, 'auth_users')).toBe(0)
    expect(importStatus(db).importId).toBe(OTHER)
    expect(importErrorOf(() => begin(db, RUN, { takeover: true })).code).toBe('import_mismatch')
  })
})

describe('rows', () => {
  test('are accepted only for the import in progress', () => {
    const { tables } = snapshot(sourceDb())
    const users = tables.find((data) => data.table === 'auth_users') as TableData
    const db = freshDb()
    expect(importErrorOf(() => importRows(db, RUN, 'auth_users', users.columns, users.rows)).code).toBe('no_import_in_progress')
    begin(db, RUN)
    expect(importErrorOf(() => importRows(db, OTHER, 'auth_users', users.columns, users.rows)).code).toBe('import_mismatch')
    expect(count(db, 'auth_users')).toBe(0)
  })

  test('a re-sent batch is skipped; a different row with the same key is a conflict', () => {
    const { tables } = snapshot(sourceDb())
    const users = tables.find((data) => data.table === 'auth_users') as TableData
    const db = freshDb()
    begin(db, RUN)
    expect(importRows(db, RUN, 'auth_users', users.columns, users.rows)).toEqual({ inserted: 2, skipped: 0 })
    expect(importRows(db, RUN, 'auth_users', users.columns, users.rows)).toEqual({ inserted: 0, skipped: 2 })
    const changed = users.rows.map((row) => [...row])
    changed[1][users.columns.indexOf('provider_name')] = 'Someone Else'
    const conflict = importErrorOf(() => importRows(db, RUN, 'auth_users', users.columns, changed))
    expect(conflict.code).toBe('row_conflict')
    expect(conflict.message).toContain(`id=${JSON.stringify(users.rows[1][users.columns.indexOf('id')])}`)
    // Nothing of the failed batch was kept, and the message names keys, never values.
    expect(conflict.message).not.toContain('Someone Else')
    expect(count(db, 'auth_users')).toBe(2)
  })

  test('rejects malformed batches before touching the table', () => {
    const { tables } = snapshot(sourceDb())
    const users = tables.find((data) => data.table === 'auth_users') as TableData
    const db = freshDb()
    begin(db, RUN)
    expect(importErrorOf(() => importRows(db, RUN, 'sqlite_schema', users.columns, users.rows)).code).toBe('unknown_table')
    expect(importErrorOf(() => importRows(db, RUN, 'auth_users', users.columns.slice(1), users.rows)).code).toBe('invalid_columns')
    expect(importErrorOf(() => importRows(db, RUN, 'auth_users', [...users.columns.slice(0, -1), 'bogus'], users.rows)).code).toBe('invalid_columns')
    expect(importErrorOf(() => importRows(db, RUN, 'auth_users', users.columns, [users.rows[0], users.rows[0]])).code).toBe('row_conflict')
    expect(importErrorOf(() => importRows(db, RUN, 'auth_users', users.columns, [[...users.rows[0].slice(1), { nested: true }]])).code).toBe('invalid_rows')
    expect(count(db, 'auth_users')).toBe(0)
  })

  test('a row whose parent is missing fails its batch and is named by primary key', () => {
    const { tables } = snapshot(sourceDb())
    const profiles = tables.find((data) => data.table === 'profiles') as TableData
    const db = freshDb()
    begin(db, RUN)
    const error = importErrorOf(() => importRows(db, RUN, 'profiles', profiles.columns, profiles.rows))
    expect(error.code).toBe('row_rejected')
    expect(error.message).toMatch(/^profiles \(id="[0-9a-f-]{36}"\): .*FOREIGN KEY/)
    expect(count(db, 'profiles')).toBe(0)
  })

  test('a row the schema refuses (CHECK) fails its batch and keeps nothing', () => {
    const { tables } = snapshot(sourceDb())
    const db = freshDb()
    begin(db, RUN)
    loadAll(db, RUN, tables.filter((data) => data.table === 'auth_users'))
    const profiles = tables.find((data) => data.table === 'profiles') as TableData
    const broken = profiles.rows.map((row) => [...row])
    broken[1][profiles.columns.indexOf('privacy_setting')] = 'everyone'
    const error = importErrorOf(() => importRows(db, RUN, 'profiles', profiles.columns, broken))
    expect(error.code).toBe('row_rejected')
    expect(error.message).toContain(`id=${JSON.stringify(broken[1][profiles.columns.indexOf('id')])}`)
    expect(count(db, 'profiles')).toBe(0)
  })
})

describe('finish', () => {
  test('verifies every table before leaving import mode, and is safe to repeat', () => {
    const { tables, expected } = snapshot(sourceDb())
    const db = freshDb()
    begin(db, RUN)
    loadAll(db, RUN, tables)

    expect(importErrorOf(() => finishImport(db, { importId: OTHER, expected })).code).toBe('import_mismatch')
    expect(importErrorOf(() => finishImport(db, { importId: RUN, expected: { auth_users: expected.auth_users } })).code).toBe('invalid_expected')

    // One row short: refused, still in import mode, the missing row can still be sent.
    const users = tables.find((data) => data.table === 'auth_users') as TableData
    const partial = freshDb()
    begin(partial, RUN)
    loadAll(partial, RUN, tables.map((data) => (data.table === 'event_logs' ? { ...data, rows: data.rows.slice(1) } : data)))
    const short = importErrorOf(() => finishImport(partial, { importId: RUN, expected }))
    expect(short.code).toBe('verification_failed')
    expect(short.message).toContain('event_logs')
    expect(importStatus(partial).inProgress).toBe(true)
    const events = tables.find((data) => data.table === 'event_logs') as TableData
    importRows(partial, RUN, 'event_logs', events.columns, events.rows)
    expect(finishImport(partial, { importId: RUN, expected }).finished).toBe(true)

    const done = finishImport(db, { importId: RUN, expected })
    expect(done.finished).toBe(true)
    expect(done.checksums.find((checksum) => checksum.table === 'auth_users')).toEqual({ table: 'auth_users', ...expected.auth_users })
    expect(importStatus(db).inProgress).toBe(false)

    // A stray batch after finish cannot change live data.
    expect(importErrorOf(() => importRows(db, RUN, 'auth_users', users.columns, users.rows)).code).toBe('no_import_in_progress')
    // Repeating finish (its first answer was lost) verifies again.
    expect(finishImport(db, { importId: RUN, expected }).finished).toBe(false)
    expect(importErrorOf(() => begin(db, RUN, { takeover: true })).code).toBe('import_mismatch')
    expect(count(db, 'auth_users')).toBe(2)
    db.run(`UPDATE profiles SET grade = 12 WHERE id = ?`, users.rows[0][users.columns.indexOf('id')])
    expect(importErrorOf(() => finishImport(db, { importId: RUN, expected })).code).toBe('verification_failed')
  })

  test('refuses a privileged account that kept a password nobody proved the address for', () => {
    const source = sourceDb()
    const admin = source.value<string>(`SELECT id FROM auth_users WHERE email_normalized = 'ana@school.example'`)
    source.run(`INSERT INTO user_roles (user_id, role) VALUES (?, 'administrator')`, admin)
    const { tables, expected } = snapshot(source)
    const db = freshDb()
    begin(db, RUN)
    loadAll(db, RUN, tables)
    const error = importErrorOf(() => finishImport(db, { importId: RUN, expected }))
    expect(error.code).toBe('privileged_unproven_password')
    expect(error.message).toContain(String(admin))
    expect(importStatus(db).inProgress).toBe(true)

    // Without the password (what the exporter does), the same data finishes.
    const users = tables.find((data) => data.table === 'auth_users') as TableData
    const reset = users.rows.map((row) => (row[users.columns.indexOf('id')] === admin
      ? row.map((value, index) => (['password_salt', 'password_verifier'].includes(users.columns[index]) ? null : value))
      : row))
    const fixed = snapshotOf(tables.map((data) => (data.table === 'auth_users' ? { ...data, rows: reset } : data)))
    begin(db, OTHER, { takeover: true })
    loadAll(db, OTHER, fixed.tables)
    expect(finishImport(db, { importId: OTHER, expected: fixed.expected }).finished).toBe(true)
  })
})

/** Expectations for rows that did not come straight from a database. */
function snapshotOf(tables: TableData[]): { tables: TableData[]; expected: ExpectedTables } {
  const expected: ExpectedTables = {}
  for (const data of tables) expected[data.table] = { rows: data.rows.length, sha256: createHash('sha256').update(data.rows.map((row) => canonicalLine(row)).join('')).digest('hex') }
  return { tables, expected }
}

describe('checksum', () => {
  test('is the SHA-256 of the canonical lines, whatever order the rows were inserted in', () => {
    const { tables, expected } = snapshot(sourceDb())
    const db = freshDb()
    begin(db, RUN)
    loadAll(db, RUN, tables.map((data) => ({ ...data, rows: [...data.rows].reverse() })), 1)
    for (const data of tables) expect(tableChecksum(db, data.table)).toEqual({ table: data.table, ...expected[data.table] })
  })

  test('changes when any single value changes, including NULL versus empty text', () => {
    const { tables } = snapshot(sourceDb())
    const db = freshDb()
    begin(db, RUN)
    loadAll(db, RUN, tables)
    const id = db.value<string>('SELECT id FROM profiles ORDER BY id LIMIT 1')
    const seen = new Set<string>()
    for (const grade of [11, 12, null]) {
      db.run(`UPDATE profiles SET grade = ? WHERE id = ?`, grade, id)
      seen.add(tableChecksum(db, 'profiles').sha256)
    }
    expect(seen.size).toBe(3)
    db.run(`UPDATE profiles SET grade = 11 WHERE id = ?`, id)
    expect(seen.has(tableChecksum(db, 'profiles').sha256)).toBe(true)
    expect(canonicalLine([null])).not.toBe(canonicalLine(['']))
    expect(canonicalLine([1])).not.toBe(canonicalLine(['1']))
  })
})

test('only the import operations run while an import is in progress', () => {
  expect(isImportOperation('dataImportRows')).toBe(true)
  expect(isImportOperation('dataImportStartPicture')).toBe(true)
  expect(isImportOperation('callRpc')).toBe(false)
  expect(isImportOperation('pruneAuthState')).toBe(false)
  expect(isImportOperation('signInWithPassword')).toBe(false)
})

import { execFileSync } from 'node:child_process'
import { rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, test } from 'vitest'
import { unstable_startWorker } from 'wrangler'
import { IMPORT_CONFIRMATION } from '../../src/admin/import'
import { MigrationError } from '../../tools/migrate/bundle'
import { importBundle, validateBundle, verifyImport, type Fetcher, type ImportOptions, type ValidatedBundle } from '../../tools/migrate/import-cloudflare'
import { passwordKey } from '../support/passwords'
import { addAvatars, EMAILS, fakePng, IDS, PASSWORDS } from './fixture'

/**
 * A full rehearsal of the cutover in the real Workers runtime (local
 * workerd): the bundled Worker in maintenance mode, a real SQLite-backed
 * Durable Object and a real R2 bucket, driven by the same client code
 * `pnpm migrate import` runs, against a bundle exported from a synthetic copy
 * of the original database. Covers lost responses, overlapping and abandoned
 * runs, restore over a database that has changed since, and stale pictures.
 */

const here = dirname(fileURLToPath(import.meta.url))
const KEY = 'rehearsal-maintenance-key'
let apiUrl: string

type Worker = Awaited<ReturnType<typeof unstable_startWorker>>
let worker: Worker
let bundle: { dir: string }
let validated: ValidatedBundle
let lastImportId = ''

const PICTURES = { ada: fakePng(1, 300), ben: fakePng(2, 500), cat: fakePng(3, 200) }
const RELEASE = 'rehearsal-release'

beforeAll(async () => {
  // The export runs in its own Node process: in-process Postgres (PGlite) and workerd sharing one
  // test worker made that worker get terminated intermittently on Windows.
  const output = execFileSync(process.execPath, ['--experimental-transform-types', '--disable-warning=ExperimentalWarning', join(here, 'export-synthetic.mjs')], { encoding: 'utf8', timeout: 120_000 })
  bundle = JSON.parse(output.trim().split('\n').pop() as string) as { dir: string }
  addAvatars(bundle.dir, [{ userId: IDS.ada, bytes: PICTURES.ada }, { userId: IDS.ben, bytes: PICTURES.ben }, { userId: IDS.cat, bytes: PICTURES.cat }])
  validated = validateBundle(bundle.dir)
  await serve('on')
}, 180_000)

async function serve(maintenance: 'on' | 'off', release = RELEASE) {
  await worker?.dispose()
  worker = await unstable_startWorker({
    config: join(here, '..', '..', 'wrangler.toml'),
    env: 'staging',
    bindings: {
      AUTH_HASH_KEY: { type: 'plain_text', value: 'rehearsal-hash-key' },
      SERVICE_API_KEY: { type: 'plain_text', value: 'rehearsal-service-key' },
      MAINTENANCE_KEY: { type: 'plain_text', value: KEY },
      MAINTENANCE_MODE: { type: 'plain_text', value: maintenance },
      REQUIRE_VERIFIED_IMPORT: { type: 'plain_text', value: 'on' },
      APP_RELEASE: { type: 'plain_text', value: release },
    },
    // No rebuilds mid-rehearsal when files change.
    dev: { persist: join(dirname(bundle.dir), 'runtime'), logLevel: 'error', server: { port: 0 }, inspector: false, watch: false },
  })
  await worker.ready
  apiUrl = (await worker.url).origin
}

afterAll(async () => {
  await worker?.dispose()
  if (bundle) {
    const parent = dirname(resolve(bundle.dir))
    if (dirname(parent) !== resolve(tmpdir()) || !basename(parent).startsWith('scheduleshare-bundle')) throw new Error('Unexpected rehearsal directory')
    rmSync(parent, { recursive: true, force: true })
  }
})

/** The CLI's transport, pointed at the local Worker. */
const direct: Fetcher = (url, init) => fetch(url, init)

function options(extra: Partial<ImportOptions> = {}): ImportOptions {
  return { apiUrl, maintenanceKey: KEY, fetch: direct, sleep: async () => {}, ...extra }
}

async function call(method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
  const response = await direct(`${apiUrl}${path}`, {
    method,
    headers: { 'X-Maintenance-Key': KEY, 'X-Maintenance-Bypass': KEY, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
    redirect: 'error',
  })
  const text = await response.text()
  let json: Record<string, unknown>
  try {
    json = text ? JSON.parse(text) as Record<string, unknown> : {}
  } catch {
    json = { text }
  }
  return { status: response.status, json }
}

async function rowsIn(table: string): Promise<number> {
  const { json } = await call('GET', `/admin/import/checksum?table=${table}`)
  return Number(json.rows)
}

async function migrationFailure(work: () => Promise<unknown>): Promise<string> {
  try {
    await work()
  } catch (error) {
    if (error instanceof MigrationError) return error.message
    throw error
  }
  throw new Error('expected a MigrationError')
}

describe('cutover rehearsal in workerd', () => {
  test('a fresh production database cannot open, even when deployed with maintenance off', async () => {
    await serve('off')
    expect((await call('GET', '/health/cutover')).status).toBe(503)
    expect((await call('POST', '/rpc/get_homepage_layout', {})).status).toBe(503)
    await serve('on')
  })
  test('the import endpoints do not exist without the maintenance key', async () => {
    const response = await direct(`${apiUrl}/admin/import/status`, { method: 'GET', headers: { 'X-Maintenance-Bypass': KEY, 'X-Maintenance-Key': 'wrong' }, redirect: 'error' })
    expect(response.status).toBe(404)
  })

  test('a bundle for another schema is refused before anything is deleted', async () => {
    const seeded = await rowsIn('course_names')
    expect(seeded).toBeGreaterThan(0)
    const refused = await call('POST', '/admin/import/begin', { importId: 'bundle-wrong-schema-1', confirm: IMPORT_CONFIRMATION, expectedFingerprint: '0'.repeat(64) })
    expect(refused.status).toBe(409)
    expect(refused.json.code).toBe('schema_mismatch')
    expect(await rowsIn('course_names')).toBe(seeded)
  })

  test('imports the bundle through lost responses and verifies every table and picture', async () => {
    const counts = new Map<string, number>()
    let lost = 0
    // Every second batch, the first picture and the first finish reach the Worker but their answers are lost.
    const lossy: Fetcher = async (url, init) => {
      const path = new URL(url).pathname
      const kind = path.startsWith('/admin/import/avatar/') ? `${init.method} avatar` : `${init.method} ${path}`
      const seen = (counts.get(kind) ?? 0) + 1
      counts.set(kind, seen)
      const response = await direct(url, init)
      const drop = (kind === 'POST /admin/import/rows' && seen % 2 === 0) || (kind === 'PUT avatar' && seen === 1) || (kind === 'POST /admin/import/finish' && seen === 1)
      if (drop) {
        await response.arrayBuffer()
        lost += 1
        throw new TypeError('fetch failed: connection reset')
      }
      return response
    }
    const log: string[] = []
    const result = await importBundle(validated, options({ fetch: lossy, log: (line) => log.push(line) }))
    lastImportId = result.importId
    expect(lost).toBeGreaterThan(3)
    expect(result.ok).toBe(true)
    expect(result.tables.every((table) => table.checksumMatches)).toBe(true)
    expect(result.uploaded).toBe(3)
    expect(result.avatars).toMatchObject({ expected: 3, stored: 3, missing: [], mismatched: [], stale: [] })
    expect(log.join('\n')).toContain('already finished earlier; verified again')
    expect(await rowsIn('auth_users')).toBe(4)

    expect(await call('GET', '/health/cutover')).toMatchObject({ status: 200, json: { ready: true, opened: false, importRelease: RELEASE } })
    expect((await call('GET', `/avatars/${IDS.ben}`)).status).toBe(503)
  })

  test('a stray batch after finish cannot change the imported data', async () => {
    const stray = await call('POST', '/admin/import/rows', { importId: lastImportId, table: 'auth_users', columns: [], rows: [] })
    expect(stray.status).toBe(409)
    expect(stray.json.code).toBe('no_import_in_progress')
  })

  test('migrated passwords sign in over HTTP with the original password; reset ones do not', async () => {
    await serve('off', 'another-release')
    expect((await call('GET', `/avatars/${IDS.ben}`)).status).toBe(503)
    await serve('off')
    const picture = await fetch(`${apiUrl}/avatars/${IDS.ben}`)
    expect(picture.status).toBe(200)
    expect(new Uint8Array(await picture.arrayBuffer())).toEqual(PICTURES.ben)
    const signIn = async (email: string, password: string) => {
      const params = await call('POST', '/auth/password/params', { email })
      expect(params.status).toBe(200)
      return call('POST', '/auth/signin', { email, password_key: passwordKey(password, String(params.json.salt)) })
    }
    const cat = await signIn(EMAILS.cat, PASSWORDS.cat)
    expect(cat.status).toBe(200)
    expect(JSON.stringify(cat.json)).toContain(IDS.cat)
    expect((await signIn(EMAILS.cat, 'Wrong-Pass-9!')).status).not.toBe(200)
    expect((await signIn(EMAILS.ada, PASSWORDS.ada)).status).not.toBe(200)
    expect((await signIn(EMAILS.dan, PASSWORDS.dan)).status).not.toBe(200)
    await serve('on')
  })

  test('an overlapping run is refused, an abandoned run closes the database, and takeover recovers', async () => {
    const abandoned = 'bundle-abandoned-run-0001'
    const begun = await call('POST', '/admin/import/begin', { importId: abandoned, confirm: IMPORT_CONFIRMATION, expectedFingerprint: validated.manifest.targetSchema.fingerprint })
    expect(begun.status).toBe(200)

    // While the database is partial, nothing but the import may use it, even with the bypass key.
    const blocked = await call('POST', '/auth/password/params', { email: EMAILS.cat })
    expect(blocked.status).toBeGreaterThanOrEqual(500)

    const other = await call('POST', '/admin/import/rows', { importId: 'bundle-another-run-0002', table: 'auth_users', columns: [], rows: [] })
    expect(other.json.code).toBe('import_mismatch')
    const second = await call('POST', '/admin/import/begin', { importId: 'bundle-another-run-0002', confirm: IMPORT_CONFIRMATION, expectedFingerprint: validated.manifest.targetSchema.fingerprint })
    expect(second.json.code).toBe('import_in_progress')

    expect(await migrationFailure(() => importBundle(validated, options()))).toContain('--takeover')
    expect(await migrationFailure(() => verifyImport(validated, options()))).toContain('still in progress')
    const log: string[] = []
    const recovered = await importBundle(validated, options({ takeover: true, log: (line) => log.push(line) }))
    lastImportId = recovered.importId
    expect(recovered.ok).toBe(true)
    expect(log.join('\n')).toContain(`replacing ${abandoned}`)
    // Pictures already stored with the right content are not sent again.
    expect(recovered.uploaded).toBe(0)
    expect((await call('POST', '/auth/password/params', { email: EMAILS.cat })).status).toBe(503)
  })

  test('verify notices any later change, and a restore puts the bundle back, removing stale pictures', async () => {
    await serve('off')
    const signUp = await call('POST', '/auth/signup', { email: 'late.signup@school.example', password_key: passwordKey('Late-Pass-1!', '$2b$10$abcdefghijklmnopqrstuu') })
    expect(signUp.status).toBe(200)
    await serve('on')
    const drifted = await verifyImport(validated, options())
    expect(drifted.ok).toBe(false)
    expect(drifted.tables.filter((table) => !table.checksumMatches).map((table) => table.table)).toEqual(expect.arrayContaining(['auth_users', 'profiles']))

    // The restore bundle no longer has Ben's picture (left out as with --allow-invalid-avatars): R2 must lose it too.
    addAvatars(bundle.dir, [{ userId: IDS.ada, bytes: PICTURES.ada }, { userId: IDS.cat, bytes: PICTURES.cat }], { rejected: [{ userId: IDS.ben, reason: 'not_png_jpeg_webp' }] })
    const restore = validateBundle(bundle.dir)
    const restored = await importBundle(restore, options())
    expect(restored.ok).toBe(true)
    expect(restored.removed).toBe(1)
    expect(await rowsIn('auth_users')).toBe(4)
    expect((await verifyImport(restore, options())).ok).toBe(true)
    await serve('off')
    const gone = await fetch(`${apiUrl}/avatars/${IDS.ben}`)
    expect(gone.status).toBe(404)
    await serve('on')
  })

  test('finish refuses while R2 differs from the bundle, and keeps the database closed', async () => {
    const importId = 'bundle-r2-check-run-0001'
    const begun = await call('POST', '/admin/import/begin', { importId, confirm: IMPORT_CONFIRMATION, expectedFingerprint: validated.manifest.targetSchema.fingerprint, takeover: true })
    expect(begun.status).toBe(200)
    const expected = Object.fromEntries(validated.manifest.tables.map((entry) => [entry.table, { rows: entry.rows, sha256: entry.sha256 }]))
    // Ada's and Cat's pictures are still in R2 from the restore; claim the bundle has none.
    const refused = await call('POST', '/admin/import/finish', { importId, expected, avatars: [] })
    expect(refused.status).toBe(409)
    expect(refused.json.code).toBe('avatar_inventory_mismatch')
    expect((refused.json.details as { stale: string[] }).stale).toEqual([IDS.ada, IDS.cat].sort())
    expect((await call('GET', '/admin/import/status')).json).toMatchObject({ import: { inProgress: true, importId } })
    // A picture whose bytes do not match the declared checksum is refused.
    const bad = await direct(`${apiUrl}/admin/import/avatar/${IDS.ada}`, {
      method: 'PUT',
      headers: { 'X-Maintenance-Key': KEY, 'X-Maintenance-Bypass': KEY, 'X-Import-Id': importId, 'X-Content-SHA256': '0'.repeat(64), 'Content-Type': 'application/octet-stream' },
      body: PICTURES.ada,
      redirect: 'error',
    })
    expect(bad.status).toBe(400)
    // Put everything back for any later run.
    expect((await importBundle(validated, options({ takeover: true }))).ok).toBe(true)
  })
})

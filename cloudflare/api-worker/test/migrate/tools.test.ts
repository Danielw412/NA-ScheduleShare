import { createHash, randomUUID } from 'node:crypto'
import { cpSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, test } from 'vitest'
import { beginImport, deployedSchema, finishImport, importRows, IMPORT_CONFIRMATION } from '../../src/admin/import'
import { Backend } from '../../src/backend'
import { applyMigrations } from '../../src/db/migrate'
import { migrations } from '../../src/db/migrations'
import {
  loadTargetSchema,
  MANIFEST_FILE,
  MigrationError,
  readManifest,
  readTableRows,
  serializeTable,
  serviceBaseUrl,
  sha256Hex,
  type Manifest,
  type MigrationReport,
  type TargetTable,
} from '../../tools/migrate/bundle'
import { expectedTables, importBundle, validateBundle, type Fetcher, type ValidatedBundle } from '../../tools/migrate/import-cloudflare'
import { exportAvatars, type StorageFetcher } from '../../tools/migrate/export-avatars'
import { openNodeDb, type NodeDb } from '../support/nodeDb'
import { passwordKey, verifierOf } from '../support/passwords'
import {
  addAvatars,
  addStorageObject,
  EMAILS,
  exportSynthetic,
  fakePng,
  fakeStorage,
  GOOGLE_SUBJECTS,
  IDS,
  PASSWORDS,
  sourceProject,
  type ExportedBundle,
  type FakeProject,
  type FakeStorageObject,
} from './fixture'

/**
 * The migration tools against a synthetic copy of the original database
 * (every Supabase migration applied to PGlite, invented accounts): export,
 * offline validation, the preflight load, and what the accounts can do once
 * the bundle is loaded.
 */

let bundle: ExportedBundle
let validated: ValidatedBundle
const cleanups: (() => void)[] = []

beforeAll(async () => {
  bundle = await exportSynthetic()
  cleanups.push(bundle.cleanup)
  validated = validateBundle(bundle.dir)
}, 120_000)

afterAll(() => {
  for (const cleanup of cleanups) cleanup()
})

function failure(work: () => unknown): string {
  try {
    work()
  } catch (error) {
    if (error instanceof MigrationError) return error.message
    throw error
  }
  throw new Error('expected a MigrationError')
}

async function asyncFailure(work: () => Promise<unknown>): Promise<string> {
  try {
    await work()
  } catch (error) {
    if (error instanceof MigrationError) return error.message
    throw error
  }
  throw new Error('expected a MigrationError')
}

/** A fresh copy of the exported bundle that a test may tamper with. */
async function copy(): Promise<ExportedBundle> {
  const fresh = await exportSynthetic()
  cleanups.push(fresh.cleanup)
  return fresh
}

/** Rewrites one table and re-signs the manifest, as an attacker or a buggy tool would: only deeper checks can catch it. */
function rewriteTable(dir: string, table: string, mutate: (rows: (string | number | null)[][], columns: string[]) => void): void {
  const manifest = readManifest(dir)
  const entry = manifest.tables.find((candidate) => candidate.table === table)
  if (!entry) throw new Error(`no ${table}`)
  const rows = readTableRows(dir, entry)
  mutate(rows, entry.columns)
  const { text } = serializeTable(loadTargetSchema().tables.get(table) as TargetTable, rows)
  writeFileSync(join(dir, entry.file), text)
  entry.rows = rows.length
  entry.bytes = Buffer.byteLength(text)
  entry.sha256 = sha256Hex(text)
  writeFileSync(join(dir, MANIFEST_FILE), `${JSON.stringify(manifest, null, 2)}\n`)
  // The picture inventory is bound to the manifest; re-sign it too.
  addAvatars(dir, [])
}

function editManifest(dir: string, edit: (manifest: Manifest) => void): void {
  const manifest = readManifest(dir)
  edit(manifest)
  writeFileSync(join(dir, MANIFEST_FILE), `${JSON.stringify(manifest, null, 2)}\n`)
}

/** Loads a validated bundle into a database the way the Worker does, and returns it with a backend on top. */
function load(source: ValidatedBundle): { db: NodeDb; backend: Backend } {
  const db = openNodeDb()
  applyMigrations(db, migrations)
  const importId = 'tools-test-load-0001'
  beginImport(db, deployedSchema(db, migrations), { importId, confirm: IMPORT_CONFIRMATION, expectedFingerprint: source.manifest.targetSchema.fingerprint, startedAt: '2026-12-01T12:00:00.000Z' })
  for (const entry of source.manifest.tables) {
    const rows = source.rows.get(entry.table) ?? []
    if (rows.length > 0) importRows(db, importId, entry.table, entry.columns, rows)
  }
  finishImport(db, { importId, expected: expectedTables(source.manifest) })
  return { db, backend: new Backend(db, { hashKey: 'tools-test' }) }
}

function report(): MigrationReport {
  return JSON.parse(readFileSync(join(bundle.dir, 'report.json'), 'utf8')) as MigrationReport
}

describe('export', () => {
  test('writes every table of the target schema in load order, with checksums of the files', () => {
    const manifest = validated.manifest
    expect(manifest.tables.map((entry) => entry.table)).toEqual(loadTargetSchema().loadOrder)
    for (const entry of manifest.tables) {
      expect(sha256Hex(readFileSync(join(bundle.dir, entry.file)))).toBe(entry.sha256)
    }
    const rows = Object.fromEntries(manifest.tables.map((entry) => [entry.table, entry.rows]))
    expect(rows).toMatchObject({ auth_users: 4, auth_identities: 2, profiles: 4, class_enrollments: 2, auth_sessions: 0, auth_tokens: 0 })
    expect(rows.course_names).toBeGreaterThan(100)
  })

  test('converts passwords and Google identities by the cutover rules', () => {
    const summary = report()
    expect(summary.passwordsMigrated).toBe(1)
    expect(summary.emailVerifiedByGoogle).toBe(1)
    expect(summary.googleIdentities).toBe(2)
    expect(summary.mustResetPassword).toEqual(expect.arrayContaining([
      { userId: IDS.ben, reason: 'empty', hasGoogleIdentity: true },
      { userId: IDS.dan, reason: 'cost_12', hasGoogleIdentity: false },
      // An administrator whose address nobody proved keeps no password.
      { userId: IDS.ada, reason: 'privileged_unproven_email', hasGoogleIdentity: false },
    ]))
    expect(summary.mustResetPassword).toHaveLength(3)
  })

  test('never writes a password hash, a source email confirmation or a session', () => {
    for (const name of readdirSync(join(bundle.dir, 'tables'))) {
      const text = readFileSync(join(bundle.dir, 'tables', name), 'utf8')
      expect(text).not.toMatch(/\$2[abxy]\$\d\d\$[./A-Za-z0-9]{53}/)
    }
    expect(readFileSync(join(bundle.dir, 'report.json'), 'utf8')).not.toContain('@')
  })

  test('refuses accounts the new system cannot represent, unless they are explicitly excluded', async () => {
    const refused = await asyncFailure(() => exportSynthetic({ withUnsupportedEmail: true }))
    expect(refused).toContain(IDS.eve)
    expect(refused).not.toContain(EMAILS.eve)
    const excluded = await exportSynthetic({ withUnsupportedEmail: true, excludeUnsupportedEmails: true })
    cleanups.push(excluded.cleanup)
    expect(excluded.result.report.excludedUsers).toEqual([IDS.eve])
    expect(excluded.result.report.droppedRows).toMatchObject({ profiles: 1, class_enrollments: 1 })
    expect(() => validateBundle(excluded.dir)).not.toThrow()
  })

  test('refuses an active Supabase ban instead of dropping it; an expired ban is ignored', async () => {
    const refused = await asyncFailure(() => exportSynthetic({}, async (oracle) => {
      await oracle.sql(`update auth.users set banned_until = now() + interval '10 days' where id = $1`, [IDS.cat])
    }))
    expect(refused).toContain('banned')
    expect(refused).toContain(IDS.cat)
    const expired = await exportSynthetic({}, async (oracle) => {
      await oracle.sql(`update auth.users set banned_until = now() - interval '10 days' where id = $1`, [IDS.cat])
    })
    cleanups.push(expired.cleanup)
    expect(expired.result.report.users).toBe(4)
  })

  test('keeps a privileged password when Google proved the address', async () => {
    const proven = await exportSynthetic({}, async (oracle) => {
      await oracle.sql(`insert into private.user_roles (user_id, role) values ($1, 'administrator')`, [IDS.ben])
      await oracle.sql(`update auth.users set encrypted_password = extensions.crypt('Ben-Pass-2!', extensions.gen_salt('bf', 10)) where id = $1`, [IDS.ben])
    })
    cleanups.push(proven.cleanup)
    expect(proven.result.report.mustResetPassword.map((entry) => entry.userId)).not.toContain(IDS.ben)
  })
})

describe('validate', () => {
  test('detects any change to a table file, the report or the manifest', async () => {
    const tampered = await copy()
    const file = join(tampered.dir, 'tables', 'profiles.ndjson')
    writeFileSync(file, readFileSync(file, 'utf8').replace('"classmates"', '"school"'))
    expect(failure(() => validateBundle(tampered.dir))).toContain('profiles.ndjson does not match the manifest')

    const report = await copy()
    writeFileSync(join(report.dir, 'report.json'), '{}\n')
    expect(failure(() => validateBundle(report.dir))).toContain('report.json is missing or was changed')

    const counted = await copy()
    editManifest(counted.dir, (manifest) => { (manifest.tables.find((entry) => entry.table === 'profiles') as { rows: number }).rows += 1 })
    expect(failure(() => validateBundle(counted.dir))).toContain('profiles: 4 rows, the manifest says 5')

    const schema = await copy()
    editManifest(schema.dir, (manifest) => { manifest.targetSchema.fingerprint = '0'.repeat(64) })
    expect(failure(() => validateBundle(schema.dir))).toContain('different database schema')

    const order = await copy()
    editManifest(order.dir, (manifest) => { manifest.tables.reverse() })
    expect(failure(() => validateBundle(order.dir))).toContain('do not match the target schema')
  })

  test('the preflight load catches a re-signed bundle that breaks a database constraint', async () => {
    const broken = await copy()
    rewriteTable(broken.dir, 'profiles', (rows, columns) => { rows[0][columns.indexOf('privacy_setting')] = 'everyone' })
    const message = failure(() => validateBundle(broken.dir))
    expect(message).toContain('Preflight')
    expect(message).toContain('row_rejected')
    expect(message).toMatch(/profiles \(id="[0-9a-f-]{36}"\)/)
  })

  test('the preflight load refuses a re-signed bundle that gives an administrator an unproven password', async () => {
    const privileged = await copy()
    const cat = load(validated).db.get<{ password_salt: string; password_verifier: string }>('SELECT password_salt, password_verifier FROM auth_users WHERE id = ?', IDS.cat)
    rewriteTable(privileged.dir, 'auth_users', (rows, columns) => {
      const ada = rows.find((row) => row[columns.indexOf('id')] === IDS.ada) as (string | number | null)[]
      ada[columns.indexOf('password_salt')] = cat?.password_salt ?? null
      ada[columns.indexOf('password_verifier')] = cat?.password_verifier ?? null
    })
    expect(failure(() => validateBundle(privileged.dir))).toContain('privileged_unproven_password')
  })

  test('refuses a bundle written by an older format', async () => {
    const old = await copy()
    editManifest(old.dir, (manifest) => { (manifest as { formatVersion: number }).formatVersion = 1 })
    expect(failure(() => validateBundle(old.dir))).toContain('Export again')
  })

  test('checks profile pictures against their inventory and the database snapshot', async () => {
    const pictures = await exportSynthetic({ pictures: [{ userId: IDS.cat, bytes: fakePng(1) }] })
    cleanups.push(pictures.cleanup)
    const [object] = readManifest(pictures.dir).storage.objects
    expect(validateBundle(pictures.dir).avatars.entries).toEqual([expect.objectContaining({ userId: IDS.cat, objectId: object.id, eTag: object.eTag })])
    writeFileSync(join(pictures.dir, 'avatars', IDS.cat), fakePng(2))
    expect(failure(() => validateBundle(pictures.dir))).toContain(`Profile picture for ${IDS.cat}: does not match`)
    // A picture the snapshot never saw, and one the snapshot saw that the inventory dropped silently.
    addAvatars(pictures.dir, [{ userId: IDS.cat, bytes: fakePng(1) }, { userId: IDS.ada, bytes: fakePng(3) }])
    expect(failure(() => validateBundle(pictures.dir))).toContain(`Profile picture for ${IDS.ada}: the database snapshot has no such object`)
    addAvatars(pictures.dir, [])
    expect(failure(() => validateBundle(pictures.dir))).toContain(`is incomplete: 1 picture(s) in the database snapshot were neither copied nor left out (user ids): ${IDS.cat}`)
    // Leaving a picture out explicitly (--allow-invalid-avatars) is still allowed.
    addAvatars(pictures.dir, [], { rejected: [{ userId: IDS.cat, reason: 'not_png_jpeg_webp' }] })
    expect(validateBundle(pictures.dir).avatars.entries).toEqual([])
  })

  test('requires a completed Storage inventory, even when it contains zero pictures', async () => {
    const pictures = await copy()
    expect(pictures.result.manifest.storage).toMatchObject({ bucket: 'profile-pictures', objects: [] })
    unlinkSync(join(pictures.dir, 'avatars', 'manifest.json'))
    expect(failure(() => validateBundle(pictures.dir))).toContain('Run export-avatars')
    const inventory = await exportAvatars(pictures.dir, { supabaseUrl: 'https://source.example', serviceKey: 'test', fetch: fakeStorage(sourceProject(pictures.dir, {})) })
    expect(inventory).toMatchObject({ entries: [], missing: [], notInBundle: [], rejected: [] })
    expect(validateBundle(pictures.dir).avatars.entries).toEqual([])
  })
})

describe('profile pictures', () => {
  const options = { supabaseUrl: 'https://source.example', serviceKey: 'test' }
  const PICTURE = { ada: fakePng(11, 120), cat: fakePng(13, 90) }
  const OTHER_FOLDER = '00000000-0000-4000-8000-0000000000ff'

  test('the export records the snapshot objects from storage.objects, and export-avatars copies exactly those', async () => {
    const source = await exportSynthetic({
      withUnsupportedEmail: true,
      excludeUnsupportedEmails: true,
      withoutAvatars: true,
      pictures: [{ userId: IDS.ada, bytes: PICTURE.ada }, { userId: IDS.cat, bytes: PICTURE.cat }, { userId: IDS.eve, bytes: fakePng(15) }],
    }, async (oracle) => {
      // A folder without a picture, and a picture of an account that does not exist.
      await addStorageObject(oracle, `${IDS.ben}/.emptyFolderPlaceholder`, new Uint8Array(0), 'application/octet-stream')
      await addStorageObject(oracle, `${OTHER_FOLDER}/avatar`, fakePng(16))
    })
    cleanups.push(source.cleanup)
    const storage = source.result.manifest.storage
    expect(storage.objects.map((object) => object.name)).toEqual([
      `${IDS.ada}/avatar`, `${IDS.ben}/.emptyFolderPlaceholder`, `${IDS.cat}/avatar`, `${IDS.eve}/avatar`, `${OTHER_FOLDER}/avatar`,
    ].sort())
    const ada = storage.objects.find((object) => object.name === `${IDS.ada}/avatar`)
    expect(ada).toMatchObject({ size: PICTURE.ada.length, eTag: `"${createHash('md5').update(PICTURE.ada).digest('hex')}"`, version: null })
    expect(ada?.id).toMatch(/^[0-9a-f-]{36}$/)
    expect(Number.isNaN(Date.parse(storage.bucketCreatedAt))).toBe(false)

    const calls: string[] = []
    const inventory = await exportAvatars(source.dir, { ...options, fetch: fakeStorage(sourceProject(source.dir, { [`${IDS.ada}/avatar`]: PICTURE.ada, [`${IDS.cat}/avatar`]: PICTURE.cat }), calls) })
    expect(inventory.bundle.manifestSha256).toBe(sha256Hex(readFileSync(join(source.dir, MANIFEST_FILE))))
    expect(inventory.entries.map((entry) => [entry.userId, entry.objectId])).toEqual([[IDS.ada, ada?.id], [IDS.cat, storage.objects.find((object) => object.name === `${IDS.cat}/avatar`)?.id]])
    expect(inventory.missing).toEqual([IDS.ben])
    // The excluded account's picture stays out, like the account (--exclude-unsupported-emails).
    expect(inventory.notInBundle).toEqual([IDS.eve, OTHER_FOLDER].sort())
    expect(calls.filter((call) => call.startsWith('GET /storage/v1/object/authenticated/'))).toEqual([IDS.ada, IDS.cat].map((id) => `GET /storage/v1/object/authenticated/profile-pictures/${id}/avatar`))
    expect(validateBundle(source.dir).avatars.entries).toHaveLength(2)
  })

  test('export-avatars refuses another project, an empty project and a bucket that changed after the snapshot', async () => {
    const source = await exportSynthetic({ withoutAvatars: true, pictures: [{ userId: IDS.ada, bytes: PICTURE.ada }, { userId: IDS.cat, bytes: PICTURE.cat }] }, async (oracle) => {
      // Newer Storage schemas version each object; the export records it where the column exists.
      await oracle.sql(`alter table storage.objects add column if not exists version text`)
      await oracle.sql(`update storage.objects set version = 'v1-' || md5(name)`)
    })
    cleanups.push(source.cleanup)
    expect(source.result.manifest.storage.objects.every((object) => object.version?.startsWith('v1-'))).toBe(true)
    const bytes = { [`${IDS.ada}/avatar`]: PICTURE.ada, [`${IDS.cat}/avatar`]: PICTURE.cat }
    const real = sourceProject(source.dir, bytes)
    const attempt = (project: FakeProject, fetchOverride?: StorageFetcher) => asyncFailure(() => exportAvatars(source.dir, { ...options, fetch: fetchOverride ?? fakeStorage(project) }))
    const catObject = (change: Partial<FakeStorageObject>) => ({ ...real, objects: real.objects.map((object) => (object.name === `${IDS.cat}/avatar` ? { ...object, ...change } : object)) })

    expect(await attempt({ bucketCreatedAt: null, objects: [] })).toContain('different or an empty project')
    expect(await attempt({ ...real, bucketCreatedAt: '2025-01-02T03:04:05.678+00:00' })).toContain('belongs to a different project')
    // Another project with the same bucket creation time and the same pictures still has other object ids.
    expect(await attempt({ ...real, objects: real.objects.map((object) => ({ ...object, id: randomUUID() })) })).toContain('different object id')
    expect(await attempt({ ...real, objects: [] })).toContain('2 folder(s) missing from Storage')
    expect(await attempt({ ...real, objects: [...real.objects, { name: `${IDS.ben}/avatar`, id: randomUUID(), bytes: fakePng(17) }] })).toContain(`1 not in the snapshot: ${IDS.ben}`)
    // Replaced after the snapshot (new eTag), or different bytes behind the old eTag.
    expect(await attempt(catObject({ bytes: fakePng(18, 90), eTag: undefined }))).toContain('different eTag')
    expect(await attempt(catObject({ bytes: fakePng(18, 90) }))).toContain('different content')
    expect(await attempt(catObject({ version: 'v2-replaced' }))).toContain('different version')
    // Listed, but gone when downloaded (Storage wraps the 404 in a 400); any other 400 is a failure.
    const download = (status: string): StorageFetcher => async (url, init) => (url.includes(`/authenticated/profile-pictures/${IDS.cat}/`)
      ? Response.json({ statusCode: status, error: 'x' }, { status: 400 })
      : fakeStorage(real)(url, init))
    expect(await attempt(real, download('404'))).toContain('deleted from Storage')
    expect(await attempt(real, download('400'))).toContain('failed with HTTP 400')
    expect(failure(() => validateBundle(source.dir))).toContain('Run export-avatars')

    await exportAvatars(source.dir, { ...options, fetch: fakeStorage(real) })
    expect(validateBundle(source.dir).avatars.entries.map((entry) => entry.userId)).toEqual([IDS.ada, IDS.cat])
  })

  test('invalid pictures stop the export unless they are explicitly left out', async () => {
    const text = new TextEncoder().encode('not a picture')
    const source = await exportSynthetic({ withoutAvatars: true, pictures: [{ userId: IDS.ada, bytes: text }] })
    cleanups.push(source.cleanup)
    const project = sourceProject(source.dir, { [`${IDS.ada}/avatar`]: text })
    expect(await asyncFailure(() => exportAvatars(source.dir, { ...options, fetch: fakeStorage(project) }))).toContain('--allow-invalid-avatars')
    const inventory = await exportAvatars(source.dir, { ...options, allowInvalid: true, fetch: fakeStorage(project) })
    expect(inventory.rejected).toEqual([{ userId: IDS.ada, objectId: project.objects[0].id, reason: 'not_png_jpeg_webp' }])
    expect(validateBundle(source.dir).avatars.entries).toEqual([])
  })

  test('a picture inventory works only with the database bundle it was taken for', async () => {
    const pictures = [{ userId: IDS.ada, bytes: PICTURE.ada }]
    const first = await exportSynthetic({ pictures })
    const second = await exportSynthetic({ withoutAvatars: true, pictures })
    cleanups.push(first.cleanup, second.cleanup)
    // Storage of the first source is another project for the second snapshot.
    const message = await asyncFailure(() => exportAvatars(second.dir, { ...options, fetch: fakeStorage(sourceProject(first.dir, { [`${IDS.ada}/avatar`]: PICTURE.ada })) }))
    expect(message).toMatch(/belongs to a different project|different object id/)
    // The first bundle's inventory copied next to the second bundle's tables.
    cpSync(join(first.dir, 'avatars'), join(second.dir, 'avatars'), { recursive: true, force: true })
    expect(failure(() => validateBundle(second.dir))).toContain('was written for a different database bundle')
    // Re-signing the database manifest also breaks the binding.
    editManifest(first.dir, (manifest) => { manifest.createdAt = '2026-12-02T00:00:00.000Z' })
    expect(failure(() => validateBundle(first.dir))).toContain('was written for a different database bundle')
  })
})

describe('accounts after loading', () => {
  test('a kept password signs in with the original password; reset ones do not', () => {
    const { backend, db } = load(validated)
    const ip = '198.51.100.20'
    const signIn = (email: string, password: string) => {
      const params = backend.passwordParams({ email, ip })
      if (params.limited) throw new Error('limited')
      return backend.signInWithPassword({ email, ip, verifier: verifierOf(passwordKey(password, params.salt)).verifier })
    }
    const cat = signIn(EMAILS.cat, PASSWORDS.cat)
    expect(cat.ok && cat.session.user.id).toBe(IDS.cat)
    expect(signIn(EMAILS.cat, 'Wrong-Pass-1!').ok).toBe(false)
    // Cost 12 and the unproven administrator: no password; the reset email is the way back in.
    expect(signIn(EMAILS.dan, PASSWORDS.dan).ok).toBe(false)
    expect(signIn(EMAILS.ada, PASSWORDS.ada).ok).toBe(false)
    expect(db.value('SELECT password_salt FROM auth_users WHERE id = ?', IDS.ada)).toBeNull()
    // Supabase stored `$2a$`; the salt handed to the browser is the same salt as `$2b$`.
    expect(String(db.value('SELECT password_salt FROM auth_users WHERE id = ?', IDS.cat))).toMatch(/^\$2b\$10\$[./A-Za-z0-9]{22}$/)
  })

  test('Google identities sign in to the same accounts; only an authoritative identity proved the address', () => {
    const { backend, db } = load(validated)
    expect(db.value('SELECT email_verified_at IS NOT NULL FROM auth_users WHERE id = ?', IDS.ben)).toBe(1)
    expect(db.value('SELECT email_verified_at IS NOT NULL FROM auth_users WHERE id = ?', IDS.cat)).toBe(0)
    for (const [key, subject] of [['ben', GOOGLE_SUBJECTS.ben], ['cat', GOOGLE_SUBJECTS.cat]] as const) {
      const started = backend.completeGoogleSignIn({ subject, email: EMAILS[key], emailVerified: true, authoritative: key === 'ben', name: null }, 'challenge-'.padEnd(43, 'x'))
      expect(started.ok).toBe(true)
      const session = started.ok ? backend.redeemOAuthExchange(started.exchangeCode, 'challenge-'.padEnd(43, 'x')) : null
      expect(session?.user.id).toBe(IDS[key])
    }
  })
})

describe('transport', () => {
  test('secrets go only to https, or http on this machine', () => {
    expect(serviceBaseUrl('https://schedule-api.example.org/', 'X')).toBe('https://schedule-api.example.org')
    expect(serviceBaseUrl('http://localhost:8787', 'X')).toBe('http://localhost:8787')
    expect(serviceBaseUrl('http://127.0.0.1:8787', 'X')).toBe('http://127.0.0.1:8787')
    expect(serviceBaseUrl('http://[::1]:8787', 'X')).toBe('http://[::1]:8787')
    expect(failure(() => serviceBaseUrl('http://schedule-api.example.org', 'X'))).toContain('https://')
    expect(failure(() => serviceBaseUrl('http://localhost.example.org', 'X'))).toContain('https://')
    expect(failure(() => serviceBaseUrl('https://user:pw@schedule-api.example.org', 'X'))).toContain('credentials')
    expect(failure(() => serviceBaseUrl('https://schedule-api.example.org/?x=1', 'X'))).toContain('query')
  })

  test('never follows a redirect and never sends the key to a plain-http remote host', async () => {
    const seen: { url: string; redirect: string; headers: Record<string, string> }[] = []
    const redirecting: Fetcher = async (url, init) => {
      seen.push({ url, redirect: init.redirect, headers: init.headers })
      return new Response(null, { status: 307, headers: { Location: 'https://elsewhere.example/' } })
    }
    const message = await asyncFailure(() => importBundle(validated, { apiUrl: 'https://api.example', maintenanceKey: 'secret-key', fetch: redirecting, sleep: async () => {} }))
    expect(message).toContain('redirect')
    expect(seen).toHaveLength(1)
    expect(seen[0].redirect).toBe('error')
    expect(seen[0].url).toBe('https://api.example/admin/import/status')

    const nothing: Fetcher = async () => { throw new Error('must not be called') }
    expect(await asyncFailure(() => importBundle(validated, { apiUrl: 'http://api.example', maintenanceKey: 'secret-key', fetch: nothing }))).toContain('https://')
  })

  test('stops before begin when the Worker runs another schema or another import', async () => {
    const calls: string[] = []
    const worker = (status: unknown): Fetcher => async (url, init) => {
      calls.push(`${init.method} ${new URL(url).pathname}`)
      return Response.json(status)
    }
    const schema = { migrations: validated.manifest.targetSchema.migrations, applied: validated.manifest.targetSchema.migrations, fingerprint: validated.manifest.targetSchema.fingerprint, consistent: true }
    expect(await asyncFailure(() => importBundle(validated, {
      apiUrl: 'https://api.example', maintenanceKey: 'k', fetch: worker({ schema: { ...schema, fingerprint: 'f'.repeat(64) }, import: { inProgress: false, importId: null, startedAt: null } }),
    }))).toContain('different database schema')
    expect(await asyncFailure(() => importBundle(validated, {
      apiUrl: 'https://api.example', maintenanceKey: 'k', fetch: worker({ schema, import: { inProgress: true, importId: 'bundle-other-run', startedAt: '2026-12-01T12:00:00.000Z' } }),
    }))).toContain('--takeover')
    expect(calls).toEqual(['GET /admin/import/status', 'GET /admin/import/status'])
  })
})

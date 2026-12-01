import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AVATAR_MANIFEST_FILE, AVATARS_DIR, MANIFEST_FILE, PROFILE_PICTURE_BUCKET, readManifest, readTableRows, sha256File, sha256Hex, topLevelName } from '../../tools/migrate/bundle'
import { exportBundle, type ExportOptions, type ExportResult, type SourceClient } from '../../tools/migrate/export'
import {
  AVATAR_MANIFEST_FORMAT,
  AVATAR_MANIFEST_VERSION,
  planAvatars,
  type AvatarManifest,
  type StorageFetcher,
} from '../../tools/migrate/export-avatars'
import { Oracle } from '../support/oracle'

/**
 * A synthetic Supabase source for the migration tests: the original schema
 * (every `supabase/migrations` file, via the test oracle) plus Supabase's
 * `auth.identities`, filled with invented accounts and schedules. No real
 * student data is ever involved.
 *
 * Accounts cover every authentication case the exporter must handle:
 *   ada    password (bcrypt cost 10, `$2a$` like GoTrue writes), administrator
 *   ben    Google only (empty password), verified Gmail identity
 *   cat    password + Google identity whose domain Google is not authoritative for
 *   dan    password with bcrypt cost 12 (cannot be kept: must reset)
 *   eve    an address the new system refuses (`..`); only with `withUnsupportedEmail`
 */

export const PASSWORDS = {
  ada: 'Alpha-Pass-1!',
  cat: 'Cat-Pass-3?',
  dan: 'Dan-Pass-4#',
} as const

export const IDS = {
  ada: '00000000-0000-4000-8000-00000000a001',
  ben: '00000000-0000-4000-8000-00000000b002',
  cat: '00000000-0000-4000-8000-00000000c003',
  dan: '00000000-0000-4000-8000-00000000d004',
  eve: '00000000-0000-4000-8000-00000000e005',
} as const

export const EMAILS = {
  ada: 'ada@school.example',
  ben: 'ben.example@gmail.com',
  cat: 'cat@school.example',
  dan: 'dan@school.example',
  eve: 'eve..double@school.example',
} as const

export const GOOGLE_SUBJECTS = { ben: '109000000000000000001', cat: '109000000000000000002', eve: '109000000000000000005' } as const

const IDENTITIES_DDL = /* sql */ `
create table if not exists auth.identities (
  provider_id text not null,
  user_id uuid not null references auth.users(id) on delete cascade,
  identity_data jsonb not null,
  provider text not null,
  last_sign_in_at timestamptz,
  created_at timestamptz default now(),
  updated_at timestamptz default now(),
  id uuid primary key default gen_random_uuid(),
  unique (provider_id, provider)
);`

export interface SourceOptions {
  withUnsupportedEmail?: boolean
  /** Profile pictures in the source's Storage, recorded in `storage.objects` as `<user id>/avatar`. */
  pictures?: { userId: string; bytes: Uint8Array }[]
}

/** Records an object in the source's `storage.objects` the way Supabase Storage does (quoted MD5 eTag, size, mime type). */
export async function addStorageObject(oracle: Oracle, name: string, bytes: Uint8Array, mimetype = 'image/png'): Promise<void> {
  await oracle.sql(
    `insert into storage.objects (bucket_id, name, metadata) values ($1, $2, $3::jsonb)`,
    [PROFILE_PICTURE_BUCKET, name, JSON.stringify({ eTag: `"${md5(bytes)}"`, size: bytes.length, mimetype })],
  )
}

function md5(bytes: Uint8Array): string {
  return createHash('md5').update(bytes).digest('hex')
}

async function addUser(oracle: Oracle, key: keyof typeof IDS, name: string, password: { text: string; cost: number } | null): Promise<void> {
  await oracle.sql(
    `insert into auth.users (id, email, encrypted_password, raw_user_meta_data, created_at, updated_at, last_sign_in_at)
     values ($1, $2, case when $3::text is null then '' else extensions.crypt($3::text, extensions.gen_salt('bf', $4::int)) end,
             jsonb_build_object('full_name', $5::text), now() - interval '30 days', now() - interval '2 days', now() - interval '1 day')`,
    [IDS[key], EMAILS[key], password?.text ?? null, password?.cost ?? 10, name],
  )
  await oracle.sql(`update public.profiles set grade = 11, privacy_setting = 'classmates', onboarding_completed = true where id = $1`, [IDS[key]])
}

async function addGoogleIdentity(oracle: Oracle, userId: string, subject: string, data: Record<string, unknown>): Promise<void> {
  await oracle.sql(
    `insert into auth.identities (provider_id, user_id, identity_data, provider, created_at, last_sign_in_at)
     values ($1, $2, $3::jsonb, 'google', now() - interval '20 days', now() - interval '1 day')`,
    [subject, userId, JSON.stringify({ sub: subject, ...data })],
  )
}

async function courseId(oracle: Oracle, normalized: string): Promise<string> {
  const rows = await oracle.sql<{ id: string }>('select id::text as id from public.course_names where normalized_name = $1', [normalized])
  if (rows.length !== 1) throw new Error(`fixture course ${normalized} not found`)
  return rows[0].id
}

/** Opens a fresh copy of the original database and fills it with the synthetic school. */
export async function openSource(options: SourceOptions = {}): Promise<Oracle> {
  const oracle = await Oracle.open()
  await oracle.sql(IDENTITIES_DDL)
  // `crypt`/`gen_salt` live wherever pgcrypto was created; make both spellings work.
  await oracle.sql(`create schema if not exists extensions`)
  const where = await oracle.sql<{ schema: string }>(`select n.nspname as schema from pg_proc p join pg_namespace n on n.oid = p.pronamespace where p.proname = 'gen_salt' limit 1`)
  if (where[0]?.schema !== 'extensions') {
    await oracle.sql(`create or replace function extensions.crypt(text, text) returns text language sql as $$ select ${where[0].schema}.crypt($1, $2) $$`)
    await oracle.sql(`create or replace function extensions.gen_salt(text, int) returns text language sql volatile as $$ select ${where[0].schema}.gen_salt($1, $2) $$`)
  }

  await addUser(oracle, 'ada', 'Ada Example', { text: PASSWORDS.ada, cost: 10 })
  await addUser(oracle, 'ben', 'Ben Example', null)
  await addUser(oracle, 'cat', 'Cat Example', { text: PASSWORDS.cat, cost: 10 })
  await addUser(oracle, 'dan', 'Dan Example', { text: PASSWORDS.dan, cost: 12 })
  await addGoogleIdentity(oracle, IDS.ben, GOOGLE_SUBJECTS.ben, { email: EMAILS.ben, email_verified: true, name: 'Ben Example' })
  // Google verified the address, but Google does not host school.example: proves nothing.
  await addGoogleIdentity(oracle, IDS.cat, GOOGLE_SUBJECTS.cat, { email: EMAILS.cat, email_verified: true })
  await oracle.sql(`insert into private.user_roles (user_id, role) values ($1, 'administrator')`, [IDS.ada])
  if (options.withUnsupportedEmail) {
    await addUser(oracle, 'eve', 'Eve Example', { text: 'Eve-Pass-5%', cost: 10 })
    await addGoogleIdentity(oracle, IDS.eve, GOOGLE_SUBJECTS.eve, { email: EMAILS.eve, email_verified: true })
  }

  // Schedules, written through the original functions so every derived row (history, events) is real.
  const physics = await courseId(oracle, 'academic physics')
  const enrollment = await oracle.rpc('authenticated', IDS.ada, 'create_class_and_enroll', {
    p_course_name_id: physics,
    p_new_course_name: null,
    p_teacher_last_name: 'Smith',
    p_academic_term: 'full_year',
    p_is_double_period: false,
    p_meeting_slots: [{ day_type: 'A', period_number: 2 }, { day_type: 'B', period_number: 2 }],
    p_confirmed_no_course_match: false,
  }) as string
  const classRows = await oracle.sql<{ class_id: string }>('select class_id::text as class_id from public.class_enrollments where id = $1', [enrollment])
  await oracle.rpc('authenticated', IDS.cat, 'create_class_and_enroll', {
    p_course_name_id: physics,
    p_new_course_name: null,
    p_teacher_last_name: 'Smith',
    p_academic_term: 'full_year',
    p_is_double_period: false,
    p_meeting_slots: [{ day_type: 'A', period_number: 2 }, { day_type: 'B', period_number: 2 }],
    p_confirmed_no_course_match: false,
  })
  if (options.withUnsupportedEmail) {
    await oracle.rpc('authenticated', IDS.eve, 'create_class_and_enroll', {
      p_course_name_id: physics,
      p_new_course_name: null,
      p_teacher_last_name: 'Smith',
      p_academic_term: 'full_year',
      p_is_double_period: false,
      p_meeting_slots: [{ day_type: 'A', period_number: 2 }, { day_type: 'B', period_number: 2 }],
      p_confirmed_no_course_match: false,
    })
  }
  await oracle.rpc('authenticated', IDS.ada, 'get_or_create_schedule_share', {})
  if (classRows.length !== 1) throw new Error('fixture class not created')
  for (const picture of options.pictures ?? []) await addStorageObject(oracle, `${picture.userId}/avatar`, picture.bytes)
  return oracle
}

/** The oracle as the exporter's `SourceClient` (PGlite speaks the same protocol subset as `pg`). */
export function sourceClient(oracle: Oracle): SourceClient {
  return { query: async (text, params) => ({ rows: (await oracle.pg.query(text, params)).rows as unknown[] }) }
}

export interface ExportedBundle {
  dir: string
  result: ExportResult
  cleanup(): void
}

export function tempDir(prefix: string): { dir: string; cleanup(): void } {
  const dir = mkdtempSync(join(tmpdir(), `${prefix}-`))
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) }
}

/**
 * Exports a fresh synthetic source into a new temporary directory; `arrange` may change the source first.
 * Unless `withoutAvatars`, the picture inventory is then written for `pictures` (see `addAvatars`).
 */
export async function exportSynthetic(options: SourceOptions & ExportOptions & { withoutAvatars?: boolean } = {}, arrange?: (oracle: Oracle) => Promise<void>): Promise<ExportedBundle> {
  const oracle = await openSource(options)
  const parent = tempDir('scheduleshare-bundle')
  const dir = join(parent.dir, 'bundle')
  try {
    if (arrange) await arrange(oracle)
    const result = await exportBundle(sourceClient(oracle), dir, { ...options, now: () => new Date('2026-12-01T12:00:00.000Z') })
    if (!options.withoutAvatars) addAvatars(dir, options.pictures ?? [])
    return { dir, result, cleanup: parent.cleanup }
  } catch (error) {
    parent.cleanup()
    throw error
  } finally {
    await oracle.close()
  }
}

/** A tiny but real PNG header followed by distinguishing bytes; `sniffImageType` accepts it. */
export function fakePng(seed: number, length = 64): Uint8Array {
  const bytes = new Uint8Array(length)
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  for (let index = 8; index < length; index += 1) bytes[index] = (seed * 31 + index) & 0xff
  return bytes
}

/** Pictures the rehearsal's source holds (export-synthetic.mjs) and imports. */
export const SAMPLE_PICTURES = { ada: fakePng(1, 300), ben: fakePng(2, 500), cat: fakePng(3, 200) }

/**
 * Writes a bundle's picture inventory the way `export-avatars` would (without
 * Supabase Storage), bound to the bundle's manifest and taking object ids
 * from its Storage snapshot. `rejected` pictures are left out as with
 * `--allow-invalid-avatars`. A picture the snapshot does not have gets an
 * invented object id, which validation must refuse. Replaces any earlier
 * inventory (picture files it no longer lists stay on disk, unused).
 */
export function addAvatars(dir: string, pictures: { userId: string; bytes: Uint8Array }[], extra: { rejected?: { userId: string; reason: string }[] } = {}): AvatarManifest {
  const bundle = readManifest(dir)
  const users = bundle.tables.find((entry) => entry.table === 'auth_users')
  if (!users) throw new Error('fixture bundle has no auth_users')
  const userIds = new Set(readTableRows(dir, users).map((row) => String(row[users.columns.indexOf('id')])))
  const plan = planAvatars(bundle.storage, userIds)
  const objectOf = (userId: string) => plan.pictures.find((picture) => picture.userId === userId)?.object
  mkdirSync(join(dir, AVATARS_DIR), { recursive: true })
  const manifest: AvatarManifest = {
    format: AVATAR_MANIFEST_FORMAT,
    formatVersion: AVATAR_MANIFEST_VERSION,
    bundle: { manifestSha256: sha256File(join(dir, MANIFEST_FILE)), sourceSnapshotAt: bundle.sourceSnapshotAt },
    createdAt: '2026-12-01T12:00:00.000Z',
    bucket: bundle.storage.bucket,
    bucketCreatedAt: bundle.storage.bucketCreatedAt,
    entries: pictures.map(({ userId, bytes }) => {
      writeFileSync(join(dir, AVATARS_DIR, userId), bytes)
      const object = objectOf(userId)
      return {
        userId,
        bytes: bytes.length,
        sha256: sha256Hex(bytes),
        contentType: 'image/png' as const,
        objectId: object?.id ?? randomUUID(),
        version: object?.version ?? null,
        eTag: object?.eTag ?? null,
      }
    }),
    notInBundle: plan.notInBundle,
    missing: plan.missing,
    rejected: (extra.rejected ?? []).map(({ userId, reason }) => ({ userId, objectId: objectOf(userId)?.id ?? randomUUID(), reason })),
  }
  writeFileSync(join(dir, AVATARS_DIR, AVATAR_MANIFEST_FILE), `${JSON.stringify(manifest, null, 2)}\n`)
  return manifest
}

export interface FakeStorageObject {
  name: string
  id: string
  bytes: Uint8Array
  /** Defaults to the quoted MD5 of `bytes`, as Storage reports a single-part upload. */
  eTag?: string
  version?: string
}

/** A Supabase project's Storage as the tools see it; `bucketCreatedAt: null` is a project without the bucket. */
export interface FakeProject {
  bucketCreatedAt: string | null
  objects: FakeStorageObject[]
}

/** The project a bundle was exported from: its bucket and the snapshot's objects, with the given bytes. */
export function sourceProject(dir: string, bytesByName: Record<string, Uint8Array>): FakeProject {
  const { storage } = readManifest(dir)
  return {
    bucketCreatedAt: storage.bucketCreatedAt,
    objects: storage.objects.map((object) => ({
      name: object.name,
      id: object.id,
      bytes: bytesByName[object.name] ?? new Uint8Array(object.size ?? 0),
      ...(object.eTag === null ? {} : { eTag: object.eTag }),
      ...(object.version === null ? {} : { version: object.version }),
    })),
  }
}

/**
 * A fake Supabase Storage API for `exportAvatars`: bucket info, listing (root
 * and one folder) and authenticated download, with Storage's habit of
 * wrapping "not found" in HTTP 400. Records each request as `METHOD path`.
 */
export function fakeStorage(project: FakeProject, calls: string[] = []): StorageFetcher {
  const bucketPath = `/storage/v1/bucket/${PROFILE_PICTURE_BUCKET}`
  const listPath = `/storage/v1/object/list/${PROFILE_PICTURE_BUCKET}`
  const downloadPrefix = `/storage/v1/object/authenticated/${PROFILE_PICTURE_BUCKET}/`
  const notFound = () => Response.json({ statusCode: '404', error: 'not_found', message: 'Object not found' }, { status: 400 })
  const eTagOf = (object: FakeStorageObject) => object.eTag ?? `"${md5(object.bytes)}"`
  return async (url, init) => {
    const path = new URL(url).pathname
    calls.push(`${init.method} ${path}`)
    if (project.bucketCreatedAt === null) return path === listPath ? Response.json([]) : notFound()
    if (init.method === 'GET' && path === bucketPath) {
      return Response.json({ id: PROFILE_PICTURE_BUCKET, name: PROFILE_PICTURE_BUCKET, public: true, created_at: project.bucketCreatedAt })
    }
    if (init.method === 'POST' && path === listPath) {
      const { prefix, limit, offset } = JSON.parse(init.body ?? '{}') as { prefix: string; limit: number; offset: number }
      const items = prefix === ''
        ? [...new Set(project.objects.map((object) => topLevelName(object.name)))].sort().map((name) => {
          const file = project.objects.find((object) => object.name === name)
          return file ? { name, id: file.id, metadata: { eTag: eTagOf(file), size: file.bytes.length } } : { name, id: null, metadata: null }
        })
        : project.objects.filter((object) => object.name.startsWith(`${prefix}/`) && !object.name.slice(prefix.length + 1).includes('/')).map((object) => ({
          name: object.name.slice(prefix.length + 1),
          id: object.id,
          ...(object.version === undefined ? {} : { version: object.version }),
          updated_at: '2026-11-30T10:00:00.123456+00:00',
          metadata: { eTag: eTagOf(object), size: object.bytes.length, mimetype: 'image/png' },
        }))
      return Response.json(items.sort((left, right) => (left.name < right.name ? -1 : 1)).slice(offset, offset + limit))
    }
    if (init.method === 'GET' && path.startsWith(downloadPrefix)) {
      const object = project.objects.find((candidate) => candidate.name === path.slice(downloadPrefix.length))
      if (!object) return notFound()
      return new Response(object.bytes, { headers: { 'Content-Type': 'application/octet-stream', ETag: eTagOf(object) } })
    }
    return Response.json({ statusCode: '400', error: 'unexpected request' }, { status: 400 })
  }
}

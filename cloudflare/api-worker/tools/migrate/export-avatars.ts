import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { MAX_AVATAR_BYTES, sniffImageType } from '../../src/routes/avatars'
import {
  AVATAR_MANIFEST_FILE,
  AVATARS_DIR,
  instantMs,
  MANIFEST_FILE,
  MigrationError,
  readManifest,
  readTableRows,
  serviceBaseUrl,
  sha256File,
  sha256Hex,
  topLevelName,
  type StorageInventory,
  type StorageObjectRecord,
} from './bundle'

export { PROFILE_PICTURE_BUCKET } from './bundle'

/**
 * Copies profile pictures from Supabase Storage into a bundle.
 *
 * How the old site stored them (`src/lib/profile.ts` before the move, and
 * `supabase/migrations/20260717191410_profile_avatars_storage.sql`): one
 * public bucket `profile-pictures`, one object per account at
 * `<user id>/avatar`, PNG/JPEG/WebP up to 7 MB. The new Worker keeps the same
 * key layout in R2 (`avatarKey` in src/routes/avatars.ts).
 *
 * The database export recorded which objects `storage.objects` held at the
 * snapshot (`storage` in manifest.json): each object's id, version where the
 * source has one, eTag and size, and the bucket's creation time. This command
 * copies exactly those pictures and refuses, before writing the inventory, a
 * Storage API that shows anything else: a SUPABASE_URL of another (or an empty)
 * project, or pictures added, replaced or removed after the snapshot. The
 * written inventory names the SHA-256 of manifest.json, so it can never be
 * used with another bundle.
 *
 * Objects of accounts not in the bundle (for example accounts left out with
 * `--exclude-unsupported-emails`) are listed, not copied.
 */

export const AVATAR_MANIFEST_FORMAT = 'na-scheduleshare-avatar-manifest'
export const AVATAR_MANIFEST_VERSION = 1
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const SHA256 = /^[0-9a-f]{64}$/
const CONTENT_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp'])
const LIST_PAGE = 1000
const AVATAR_OBJECT = 'avatar'

export interface AvatarEntry {
  userId: string
  bytes: number
  sha256: string
  contentType: 'image/png' | 'image/jpeg' | 'image/webp'
  /** `storage.objects.id` of `<user id>/avatar` in the snapshot, and its version and eTag where known. */
  objectId: string
  version: string | null
  eTag: string | null
}

export interface AvatarManifest {
  format: typeof AVATAR_MANIFEST_FORMAT
  formatVersion: typeof AVATAR_MANIFEST_VERSION
  /** The database bundle this inventory was taken for: the SHA-256 of its manifest.json. */
  bundle: { manifestSha256: string; sourceSnapshotAt: string }
  createdAt: string
  bucket: string
  bucketCreatedAt: string
  entries: AvatarEntry[]
  /** Folders in the bucket for accounts that are not in the bundle. */
  notInBundle: string[]
  /** Account folders without an `avatar` object. */
  missing: string[]
  /** Objects that are not a storable picture, left out with `allowInvalid`. */
  rejected: { userId: string; objectId: string; reason: string }[]
}

export type StorageFetcher = (url: string, init: { method: string; headers: Record<string, string>; body?: string; redirect: 'error' }) => Promise<Response>

export interface AvatarExportOptions {
  /** `https://<project ref>.supabase.co` */
  supabaseUrl: string
  /** The service-role (or `sb_secret_...`) key; read from the environment by the CLI, never stored. */
  serviceKey: string
  fetch?: StorageFetcher
  /** Leave out objects that are not a PNG/JPEG/WebP of at most 7 MB instead of stopping. */
  allowInvalid?: boolean
  now?: () => Date
  log?: (line: string) => void
}

export interface AvatarPlan {
  /** Every top-level name the bucket's root listing must show, sorted. */
  topLevel: string[]
  /** The `<user id>/avatar` objects of accounts in the bundle, by user id. */
  pictures: { userId: string; object: StorageObjectRecord }[]
  notInBundle: string[]
  missing: string[]
}

/** What the snapshot says the bucket holds, split by what the bundle does with it. Shared by export and validation. */
export function planAvatars(storage: StorageInventory, userIds: ReadonlySet<string>): AvatarPlan {
  const byName = new Map(storage.objects.map((object) => [object.name, object]))
  const topLevel = [...new Set(storage.objects.map((object) => topLevelName(object.name)))].sort()
  const pictures: AvatarPlan['pictures'] = []
  const notInBundle: string[] = []
  const missing: string[] = []
  for (const folder of topLevel) {
    if (!UUID.test(folder) || !userIds.has(folder)) {
      notInBundle.push(folder.slice(0, 80))
      continue
    }
    const object = byName.get(`${folder}/${AVATAR_OBJECT}`)
    if (object) pictures.push({ userId: folder, object })
    else missing.push(folder)
  }
  return { topLevel, pictures, notInBundle, missing }
}

/** An eTag without weak marker and quotes, lowercased; null when absent. */
export function normalizeETag(value: unknown): string | null {
  if (typeof value !== 'string' || value.trim() === '') return null
  return value.trim().replace(/^W\//i, '').replace(/^"+|"+$/g, '').toLowerCase()
}

export function readAvatarManifest(dir: string): AvatarManifest {
  const path = join(dir, AVATARS_DIR, AVATAR_MANIFEST_FILE)
  const name = `${AVATARS_DIR}/${AVATAR_MANIFEST_FILE}`
  if (!existsSync(path)) throw new MigrationError('Profile picture export is incomplete. Run export-avatars for this bundle, including when the source bucket is empty.')
  let parsed: Partial<AvatarManifest>
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8')) as Partial<AvatarManifest>
  } catch {
    throw new MigrationError(`${name} could not be read.`)
  }
  if (parsed.format !== AVATAR_MANIFEST_FORMAT || parsed.formatVersion !== AVATAR_MANIFEST_VERSION) {
    throw new MigrationError(`${name} is not a version ${AVATAR_MANIFEST_VERSION} profile picture inventory. Run export-avatars on a fresh bundle with this version of the tools.`)
  }
  if (!parsed.bundle || typeof parsed.bundle.manifestSha256 !== 'string' || typeof parsed.bucket !== 'string' || typeof parsed.bucketCreatedAt !== 'string'
    || !Array.isArray(parsed.entries) || !Array.isArray(parsed.notInBundle) || !Array.isArray(parsed.missing) || !Array.isArray(parsed.rejected)) {
    throw new MigrationError(`${name} is incomplete.`)
  }
  for (const entry of parsed.entries as Partial<AvatarEntry>[]) {
    if (typeof entry.userId !== 'string' || !UUID.test(entry.userId)) throw new MigrationError(`${name} has an entry without a valid user id.`)
    if (typeof entry.objectId !== 'string' || !Number.isSafeInteger(entry.bytes) || typeof entry.sha256 !== 'string' || !SHA256.test(entry.sha256)
      || typeof entry.contentType !== 'string' || !CONTENT_TYPES.has(entry.contentType)) {
      throw new MigrationError(`${name}: the entry for ${entry.userId} is incomplete.`)
    }
  }
  for (const entry of parsed.rejected as Partial<AvatarManifest['rejected'][number]>[]) {
    if (typeof entry.userId !== 'string' || !UUID.test(entry.userId) || typeof entry.objectId !== 'string') throw new MigrationError(`${name} has a rejected entry without a valid user or object id.`)
  }
  return parsed as AvatarManifest
}

function storageHeaders(serviceKey: string): Record<string, string> {
  // New-style secret keys are not JWTs and go only in `apikey`; legacy service-role JWTs go in both.
  return serviceKey.startsWith('sb_') ? { apikey: serviceKey } : { apikey: serviceKey, Authorization: `Bearer ${serviceKey}` }
}

/** Storage sometimes wraps a "not found" in HTTP 400 with `statusCode: "404"`; other 400s are real failures. */
async function isNotFound(response: Response): Promise<boolean> {
  if (response.status === 404) return true
  if (response.status !== 400) return false
  const body = await response.clone().json().catch(() => null) as { statusCode?: string | number; code?: string } | null
  return Number(body?.statusCode) === 404 || body?.code === 'NoSuchKey' || body?.code === 'not_found'
}

function sample(names: string[]): string {
  const shown = names.slice(0, 5).map((name) => name.slice(0, 80))
  return `${shown.join(', ')}${names.length > shown.length ? `, and ${names.length - shown.length} more` : ''}`
}

const DIFFERENT_SOURCE = 'Check that SUPABASE_URL is the project the database was exported from and that nothing was uploaded or deleted since; if Storage changed, export the database again into a new directory.'

export async function exportAvatars(dir: string, options: AvatarExportOptions): Promise<AvatarManifest> {
  const log = options.log ?? (() => {})
  const fetcher: StorageFetcher = options.fetch ?? ((url, init) => fetch(url, init))
  const manifest = readManifest(dir)
  const manifestSha256 = sha256File(join(dir, MANIFEST_FILE))
  if (existsSync(join(dir, AVATARS_DIR, AVATAR_MANIFEST_FILE))) throw new MigrationError('The bundle already has profile pictures. Use a fresh bundle.')
  const usersEntry = manifest.tables.find((entry) => entry.table === 'auth_users')
  if (!usersEntry) throw new MigrationError('The bundle has no auth_users table.')
  const idPosition = usersEntry.columns.indexOf('id')
  const userIds = new Set(readTableRows(dir, usersEntry).map((row) => String(row[idPosition])))
  const storage = manifest.storage
  const plan = planAvatars(storage, userIds)

  // The service key goes to this host only: https (or localhost), and redirects are never followed.
  const base = serviceBaseUrl(options.supabaseUrl, 'SUPABASE_URL')
  const headers = storageHeaders(options.serviceKey)
  const bucketPath = encodeURIComponent(storage.bucket)

  // 1. The same project: the bucket the snapshot saw, created at the same instant.
  const bucket = await fetcher(`${base}/storage/v1/bucket/${bucketPath}`, { method: 'GET', headers, redirect: 'error' })
  if (await isNotFound(bucket)) throw new MigrationError(`SUPABASE_URL has no ${storage.bucket} bucket, but the database snapshot does: it is a different or an empty project. ${DIFFERENT_SOURCE}`)
  if (!bucket.ok) throw new MigrationError(`Reading the ${storage.bucket} bucket failed with HTTP ${bucket.status}. Check SUPABASE_URL and the service key.`)
  const bucketInfo = await bucket.json().catch(() => null) as { created_at?: unknown } | null
  const createdAt = instantMs(bucketInfo?.created_at)
  if (createdAt === null || createdAt !== instantMs(storage.bucketCreatedAt)) {
    throw new MigrationError(`The ${storage.bucket} bucket at SUPABASE_URL was not created at ${storage.bucketCreatedAt} like the one in the database snapshot: it belongs to a different project. ${DIFFERENT_SOURCE}`)
  }

  const list = async (prefix: string): Promise<{ name?: unknown; id?: unknown; version?: unknown; metadata?: { eTag?: unknown; size?: unknown } | null }[]> => {
    const items: { name?: unknown; id?: unknown; version?: unknown; metadata?: { eTag?: unknown; size?: unknown } | null }[] = []
    for (let offset = 0; ; offset += LIST_PAGE) {
      const response = await fetcher(`${base}/storage/v1/object/list/${bucketPath}`, {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ prefix, limit: LIST_PAGE, offset, sortBy: { column: 'name', order: 'asc' } }),
        redirect: 'error',
      })
      if (!response.ok) throw new MigrationError(`Listing the ${storage.bucket} bucket failed with HTTP ${response.status}. Check SUPABASE_URL and the service key.`)
      const page = await response.json().catch(() => null) as typeof items | null
      if (!Array.isArray(page)) throw new MigrationError('Unexpected answer when listing the bucket.')
      items.push(...page)
      if (page.length < LIST_PAGE) return items
    }
  }

  // 2. Exactly the snapshot's folders, no more and no less.
  const listed = new Set((await list('')).map((item) => item.name).filter((name): name is string => typeof name === 'string'))
  const expected = new Set(plan.topLevel)
  const onlyInStorage = [...listed].filter((name) => !expected.has(name)).sort()
  const onlyInSnapshot = plan.topLevel.filter((name) => !listed.has(name))
  if (onlyInStorage.length > 0 || onlyInSnapshot.length > 0) {
    throw new MigrationError(`The ${storage.bucket} bucket at SUPABASE_URL does not match the database snapshot (${onlyInSnapshot.length} folder(s) missing from Storage${onlyInSnapshot.length ? `: ${sample(onlyInSnapshot)}` : ''}; ${onlyInStorage.length} not in the snapshot${onlyInStorage.length ? `: ${sample(onlyInStorage)}` : ''}). Nothing was recorded. ${DIFFERENT_SOURCE}`)
  }

  // 3. Each picture: the same object (id, version, eTag, size) and the same bytes.
  const entries: AvatarEntry[] = []
  const rejected: AvatarManifest['rejected'] = []
  mkdirSync(join(dir, AVATARS_DIR), { recursive: true })
  for (const { userId, object } of plan.pictures) {
    const item = (await list(userId)).find((candidate) => candidate.name === AVATAR_OBJECT)
    const changed = (what: string) => new MigrationError(`The picture of ${userId} at SUPABASE_URL is not the object in the database snapshot (${what}). Nothing was recorded. ${DIFFERENT_SOURCE}`)
    if (!item) throw changed('not listed')
    if (item.id !== object.id) throw changed('different object id')
    if (typeof item.version === 'string' && object.version !== null && item.version !== object.version) throw changed('different version')
    const listedETag = normalizeETag(item.metadata?.eTag)
    if (listedETag !== null && object.eTag !== null && listedETag !== normalizeETag(object.eTag)) throw changed('different eTag')
    const listedSize = item.metadata?.size
    if (typeof listedSize === 'number' && object.size !== null && listedSize !== object.size) throw changed('different size')

    const response = await fetcher(`${base}/storage/v1/object/authenticated/${bucketPath}/${userId}/${AVATAR_OBJECT}`, { method: 'GET', headers, redirect: 'error' })
    if (await isNotFound(response)) throw changed('deleted from Storage')
    if (!response.ok) throw new MigrationError(`Downloading the picture of ${userId} failed with HTTP ${response.status}.`)
    const headerETag = normalizeETag(response.headers.get('etag'))
    const bytes = new Uint8Array(await response.arrayBuffer())
    const snapshotETag = normalizeETag(object.eTag)
    if (object.size !== null && bytes.length !== object.size) throw changed('different size')
    if (headerETag !== null && snapshotETag !== null && headerETag !== snapshotETag) throw changed('different eTag')
    // A single-part upload's eTag is the MD5 of its bytes: prove the content too.
    if (snapshotETag !== null && /^[0-9a-f]{32}$/.test(snapshotETag) && createHash('md5').update(bytes).digest('hex') !== snapshotETag) throw changed('different content')

    const contentType = sniffImageType(bytes.subarray(0, 16))
    const reason = bytes.length === 0 ? 'empty' : bytes.length > MAX_AVATAR_BYTES ? 'too_large' : contentType === null ? 'not_png_jpeg_webp' : null
    if (reason !== null || contentType === null) {
      if (!options.allowInvalid) throw new MigrationError(`The picture of ${userId} cannot be stored (${reason}). Pass --allow-invalid-avatars to leave such pictures out.`)
      rejected.push({ userId, objectId: object.id, reason: reason ?? 'not_png_jpeg_webp' })
      continue
    }
    writeFileSync(join(dir, AVATARS_DIR, userId), bytes)
    entries.push({ userId, bytes: bytes.length, sha256: sha256Hex(bytes), contentType, objectId: object.id, version: object.version, eTag: object.eTag })
  }
  const result: AvatarManifest = {
    format: AVATAR_MANIFEST_FORMAT,
    formatVersion: AVATAR_MANIFEST_VERSION,
    bundle: { manifestSha256, sourceSnapshotAt: manifest.sourceSnapshotAt },
    createdAt: (options.now ?? (() => new Date()))().toISOString(),
    bucket: storage.bucket,
    bucketCreatedAt: storage.bucketCreatedAt,
    entries,
    notInBundle: plan.notInBundle,
    missing: plan.missing,
    rejected,
  }
  writeFileSync(join(dir, AVATARS_DIR, AVATAR_MANIFEST_FILE), `${JSON.stringify(result, null, 2)}\n`)
  log(`Profile pictures: ${entries.length} copied; ${plan.notInBundle.length} folders of accounts not in the bundle; ${plan.missing.length} folders without a picture; ${rejected.length} left out as invalid. Storage matched the database snapshot of ${manifest.sourceSnapshotAt}.`)
  return result
}

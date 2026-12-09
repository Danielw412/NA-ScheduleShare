import { backend, type AppEnv } from '../env'
import { storage } from '../storage/bucket'
import { asRecord, boundedBody, failure, json, readJson } from '../http/respond'
import { PREVIEW_PREFIX } from '../share/previews'
import { avatarKey, deleteRetiredPictures, discardUpload, MAX_AVATAR_BYTES, PICTURE_OBJECT, putNewPicture, retryPictureDeletes, sniffImageType } from './avatars'
import { constantTimeEqual } from '../core/crypto'

/**
 * The one-time production data import (see `docs/cloudflare-cutover.md` and
 * `tools/migrate/import-cloudflare.ts`).
 *
 *   GET    /admin/import/status                  deployed schema, import in progress
 *   POST   /admin/import/begin                   { importId, confirm, expectedFingerprint, takeover? }
 *                                                schema checked, then the database is emptied
 *   POST   /admin/import/rows                    { importId, table, columns, rows } one batch
 *   GET    /admin/import/avatars?cursor=<c>      profile pictures stored in R2 (inventory page)
 *   PUT    /admin/import/avatar/<user id>        image bytes; X-Import-Id, X-Content-SHA256
 *   DELETE /admin/import/avatar/<user id>        a stale picture; X-Import-Id
 *   POST   /admin/import/finish                  { importId, expected, avatars }: references,
 *                                                privileged passwords, every table's checksum
 *                                                and the R2 inventory verified; then import mode off
 *   GET    /admin/import/checksum?table=<t>      row count + SHA-256 (read-only)
 *
 * These endpoints exist only while `MAINTENANCE_MODE` is "on" AND the request
 * carries `X-Maintenance-Key: <MAINTENANCE_KEY secret>`. Otherwise they answer
 * exactly like a path that does not exist. In maintenance mode `index.ts`
 * additionally requires the same key in `X-Maintenance-Bypass` before any
 * route runs. The key is deliberately not the Schedule Engine's
 * `SERVICE_API_KEY`: that one lives on a laptop and must never be able to
 * replace the database.
 */

const PREFIX = '/admin/import'
const AVATAR_PATH = /^\/admin\/import\/avatar\/([^/]+)$/
const USER_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const SHA256_HEX = /^[0-9a-f]{64}$/
/** The loader refuses batches over `MAX_BATCH_PAYLOAD_BYTES` (Durable Object string limit); the body adds a little framing. */
const MAX_ROWS_BODY_BYTES = 2 * 1024 * 1024
/** The finish body lists every table and every profile picture. */
const MAX_FINISH_BODY_BYTES = 4 * 1024 * 1024
const MAX_CONTROL_BODY_BYTES = 16 * 1024
const INVENTORY_PAGE = 1000
/** How many user ids an inventory mismatch lists. */
const MAX_LISTED_IDS = 50

/** The import replaces the whole database, so it has its own key (`X-Maintenance-Key`), never the Schedule Engine's. */
function hasMaintenanceKey(request: Request, env: AppEnv): boolean {
  const presented = request.headers.get('X-Maintenance-Key')
  return Boolean(presented && env.MAINTENANCE_KEY && constantTimeEqual(presented, env.MAINTENANCE_KEY))
}

function notFound(request: Request, env: AppEnv): Response {
  return failure(request, env, 404, 'not_found', 'No such endpoint.')
}

const BAD_REQUEST = new Set(['unknown_table', 'invalid_columns', 'invalid_rows', 'confirmation_required', 'invalid_import_id', 'invalid_expected'])
const CONFLICT = new Set([
  'no_import_in_progress', 'import_in_progress', 'import_mismatch', 'schema_mismatch', 'row_conflict',
  'foreign_key_violations', 'privileged_unproven_password', 'verification_failed', 'schema_cycle',
])

function statusFor(code: string): number {
  if (BAD_REQUEST.has(code)) return 400
  if (CONFLICT.has(code)) return 409
  return 422
}

type ImportEnvelope<T> = { ok: true; value: T } | { ok: false; error: { code: string; message: string; details: unknown } }

function result<T>(request: Request, env: AppEnv, envelope: ImportEnvelope<T>): Response {
  if (envelope.ok) return json(request, env, 200, envelope.value)
  return json(request, env, statusFor(envelope.error.code), { code: envelope.error.code, message: envelope.error.message, details: envelope.error.details ?? null, hint: null })
}

function conflict(request: Request, env: AppEnv, code: string, message: string, details: unknown): Response {
  return json(request, env, 409, { code, message, details, hint: null })
}

async function sha256Hex(bytes: ArrayBuffer): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes)
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('')
}

// ------------------------------------------------------------------ profile pictures

export interface StoredAvatar {
  userId: string
  bytes: number
  /** Recorded when the import stored the picture; null for a picture stored any other way. */
  sha256: string | null
}

interface InventoryPage {
  avatars: StoredAvatar[]
  unused: string[]
  /** Keys that are neither a profile picture nor a share preview. */
  otherKeys: string[]
  cursor: string | null
}

async function inventoryPage(env: AppEnv, cursor: string | undefined): Promise<InventoryPage> {
  const listing = await storage(env).list({ cursor, limit: INVENTORY_PAGE, include: ['customMetadata'] })
  const avatars: StoredAvatar[] = []
  const unused: string[] = []
  const otherKeys: string[] = []
  const users = listing.objects.flatMap(object => PICTURE_OBJECT.exec(object.key)?.slice(1) ?? [])
  const selected = users.length ? await backend(env, 'dataImportPictureKeys', users) : {}
  for (const object of listing.objects) {
    const match = PICTURE_OBJECT.exec(object.key)
    if (match) {
      if (object.size === 0 && object.customMetadata?.canceledUpload === '1') continue
      const activeKey = Object.hasOwn(selected, match[1]) ? selected[match[1]] : avatarKey(match[1])
      if (activeKey !== object.key) {
        unused.push(object.key)
        continue
      }
      const recorded = object.customMetadata?.sha256
      avatars.push({ userId: match[1], bytes: object.size, sha256: typeof recorded === 'string' && SHA256_HEX.test(recorded) ? recorded : null })
    } else if (!object.key.startsWith(PREVIEW_PREFIX)) {
      // Share previews are derived from share data and pruned on their own; anything else is reported.
      otherKeys.push(object.key.slice(0, 200))
    }
  }
  return { avatars, unused, otherKeys, cursor: listing.truncated ? listing.cursor : null }
}

/** The whole inventory, for the final comparison. */
async function fullInventory(env: AppEnv): Promise<Omit<InventoryPage, 'cursor'>> {
  const avatars: StoredAvatar[] = []
  const unused: string[] = []
  const otherKeys: string[] = []
  let cursor: string | undefined
  for (;;) {
    const page = await inventoryPage(env, cursor)
    avatars.push(...page.avatars)
    unused.push(...page.unused)
    otherKeys.push(...page.otherKeys)
    if (!page.cursor) return { avatars, unused, otherKeys }
    cursor = page.cursor
  }
}

function parseExpectedAvatars(value: unknown): Map<string, { bytes: number; sha256: string }> | null {
  if (!Array.isArray(value)) return null
  const expected = new Map<string, { bytes: number; sha256: string }>()
  for (const item of value) {
    const entry = asRecord(item)
    if (typeof entry.userId !== 'string' || !USER_ID.test(entry.userId) || expected.has(entry.userId)) return null
    if (!Number.isSafeInteger(entry.bytes) || typeof entry.sha256 !== 'string' || !SHA256_HEX.test(entry.sha256)) return null
    expected.set(entry.userId, { bytes: entry.bytes as number, sha256: entry.sha256 })
  }
  return expected
}

/** Compares R2 with the bundle's picture list: missing, different, and stale (not in the bundle) pictures, by user id. */
export function compareInventory(expected: Map<string, { bytes: number; sha256: string }>, stored: StoredAvatar[]): { missing: string[]; mismatched: string[]; stale: string[] } {
  const present = new Map(stored.map((avatar) => [avatar.userId, avatar]))
  const missing = [...expected.keys()].filter((userId) => !present.has(userId)).sort()
  const mismatched = [...expected.entries()]
    .filter(([userId, entry]) => present.has(userId) && (present.get(userId)?.bytes !== entry.bytes || present.get(userId)?.sha256 !== entry.sha256))
    .map(([userId]) => userId)
    .sort()
  const stale = stored.filter((avatar) => !expected.has(avatar.userId)).map((avatar) => avatar.userId).sort()
  return { missing, mismatched, stale }
}

/** Stores a migrated profile picture with the same key, checks and metadata as `PUT /avatars/me`, plus its SHA-256. */
async function importAvatar(request: Request, env: AppEnv, userId: string): Promise<Response> {
  const declaredSha = (request.headers.get('X-Content-SHA256') ?? '').toLowerCase()
  if (!SHA256_HEX.test(declaredSha)) return failure(request, env, 400, 'checksum_required', 'Send the SHA-256 of the image in X-Content-SHA256.')
  const declared = Number(request.headers.get('Content-Length') ?? '0')
  if (Number.isFinite(declared) && declared > MAX_AVATAR_BYTES) return failure(request, env, 413, 'payload_too_large', 'Profile pictures must be 7 MB or smaller.')
  const buffer = await boundedBody(request, MAX_AVATAR_BYTES).arrayBuffer()
  if (buffer.byteLength === 0) return failure(request, env, 400, 'empty_file', 'The image is empty.')
  const contentType = sniffImageType(new Uint8Array(buffer, 0, Math.min(buffer.byteLength, 16)))
  if (!contentType) return failure(request, env, 415, 'unsupported_image', 'Only PNG, JPEG, and WebP images are stored.')
  const sha256 = await sha256Hex(buffer)
  if (sha256 !== declaredSha) return failure(request, env, 400, 'checksum_mismatch', 'The image does not match X-Content-SHA256.')
  // Only pictures of imported accounts, and only for the import in progress.
  const importId = request.headers.get('X-Import-Id')
  const upload = await backend(env, 'dataImportStartPicture', importId, userId)
  if (!upload.ok) return result(request, env, upload)
  // R2 checks the bytes against the SHA-256 as well, and keeps it for the inventory.
  const { key } = upload.value
  try {
    const stored = await putNewPicture(storage(env), key, buffer, {
      sha256,
      httpMetadata: { contentType, cacheControl: 'public, max-age=60' },
      customMetadata: { sha256 },
    })
    if (!stored) {
      await discardUpload(env, userId, key)
      return conflict(request, env, 'import_mismatch', 'This upload was canceled. Start a new upload for the active run.', null)
    }
    const published = await backend(env, 'dataImportSelectPicture', importId, userId, key)
    if (!published.ok) {
      await discardUpload(env, userId, key)
      return result(request, env, published)
    }
    if (published.value.previous) await deleteRetiredPictures(env, [published.value.previous])
  } catch (error) {
    await discardUpload(env, userId, key)
    throw error
  }
  return json(request, env, 200, { stored: true, bytes: buffer.byteLength, contentType, sha256 })
}

async function removeAvatar(request: Request, env: AppEnv, userId: string): Promise<Response> {
  const removed = await backend(env, 'dataImportSelectPicture', request.headers.get('X-Import-Id'), userId, null)
  if (!removed.ok) return result(request, env, removed)
  if (removed.value.previous) await deleteRetiredPictures(env, [removed.value.previous])
  return json(request, env, 200, { removed: true })
}

async function finish(request: Request, env: AppEnv): Promise<Response> {
  const body = asRecord(await readJson(request, MAX_FINISH_BODY_BYTES))
  const expectedAvatars = parseExpectedAvatars(body.avatars)
  if (!expectedAvatars) return failure(request, env, 400, 'invalid_expected', 'avatars must list { userId, bytes, sha256 } once per picture.')
  // Pictures first: the database marker is cleared only when R2 matches the bundle as well.
  const { picture_revision: pictureRevision } = await backend(env, 'dataImportReceipt')
  let inventory = await fullInventory(env)
  // A crash between the R2 write and the SQLite pointer update can leave bytes at an unused key.
  for (let offset = 0; offset < inventory.unused.length; offset += INVENTORY_PAGE) {
    const queued = await backend(env, 'dataImportRetireOrphans', body.importId, inventory.unused.slice(offset, offset + INVENTORY_PAGE))
    if (!queued.ok) return result(request, env, queued)
  }
  // Bound each request's R2 subrequests. The CLI retries a 503 and continues the durable queue.
  for (let batch = 0; batch < 4; batch++) {
    if (!await retryPictureDeletes(env)) break
    if (batch === 3 && (await backend(env, 'dataImportRetiredPictures')).length) {
      return failure(request, env, 503, 'picture_cleanup_pending', 'Finishing profile picture cleanup. Retry this request.')
    }
  }
  if (inventory.unused.length) {
    inventory = await fullInventory(env)
    if (inventory.unused.length) return conflict(request, env, 'verification_failed', 'Profile picture writes are still outstanding.', { count: inventory.unused.length })
  }
  const { missing, mismatched, stale } = compareInventory(expectedAvatars, inventory.avatars)
  if (missing.length + mismatched.length + stale.length > 0) {
    return conflict(
      request, env, 'avatar_inventory_mismatch',
      `Profile pictures differ from the bundle: ${missing.length} missing, ${mismatched.length} different, ${stale.length} not in the bundle.`,
      { missing: missing.slice(0, MAX_LISTED_IDS), mismatched: mismatched.slice(0, MAX_LISTED_IDS), stale: stale.slice(0, MAX_LISTED_IDS) },
    )
  }
  const finished = await backend(env, 'dataImportFinish', { importId: body.importId, expected: body.expected, pictureRevision, release: env.APP_RELEASE })
  if (!finished.ok) return result(request, env, finished)
  return json(request, env, 200, { ...finished.value, avatars: inventory.avatars.length, otherKeys: inventory.otherKeys.slice(0, MAX_LISTED_IDS) })
}

export async function handleAdminImport(request: Request, env: AppEnv, url: URL): Promise<Response | null> {
  if (url.pathname !== PREFIX && !url.pathname.startsWith(`${PREFIX}/`)) return null
  // Indistinguishable from an unknown path unless both conditions hold.
  if (env.MAINTENANCE_MODE !== 'on' || !hasMaintenanceKey(request, env)) return notFound(request, env)

  const action = url.pathname.slice(PREFIX.length)
  if (action === '/status' && request.method === 'GET') {
    return result(request, env, await backend(env, 'dataImportStatus'))
  }
  if (action === '/begin' && request.method === 'POST') {
    const body = asRecord(await readJson(request, MAX_CONTROL_BODY_BYTES))
    return result(request, env, await backend(env, 'dataImportBegin', {
      importId: body.importId, confirm: body.confirm, expectedFingerprint: body.expectedFingerprint, takeover: body.takeover,
    }))
  }
  if (action === '/rows' && request.method === 'POST') {
    const body = asRecord(await readJson(request, MAX_ROWS_BODY_BYTES))
    return result(request, env, await backend(env, 'dataImportRows', { importId: body.importId, table: body.table, columns: body.columns, rows: body.rows }))
  }
  if (action === '/finish' && request.method === 'POST') return finish(request, env)
  if (action === '/checksum' && request.method === 'GET') {
    return result(request, env, await backend(env, 'dataImportChecksum', url.searchParams.get('table') ?? ''))
  }
  if (action === '/avatars' && request.method === 'GET') {
    const cursor = url.searchParams.get('cursor')
    return json(request, env, 200, await inventoryPage(env, cursor && cursor.length <= 1000 ? cursor : undefined))
  }
  const avatar = AVATAR_PATH.exec(url.pathname)
  if (avatar) {
    const userId = avatar[1]
    if (!USER_ID.test(userId)) return failure(request, env, 400, 'invalid_user_id', 'The user id must be a lowercase UUID.')
    if (request.method === 'PUT') return importAvatar(request, env, userId)
    if (request.method === 'DELETE') return removeAvatar(request, env, userId)
  }
  return notFound(request, env)
}

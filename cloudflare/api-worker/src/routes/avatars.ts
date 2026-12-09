import { isUuid } from '../core/values'
import { backend, type AppEnv } from '../env'
import { bearerToken, boundedBody, corsHeaders, failure, json } from '../http/respond'
import { storage, StorageLimitError, type GuardedBucket, type GuardedPutOptions } from '../storage/bucket'

/**
 * Profile pictures, stored in R2 under each user's prefix. SQLite selects the
 * current object. Existing pictures can still use the original avatar key.
 *
 *   GET    /avatars/<user id>   public, cacheable for a minute
 *   PUT    /avatars/me          the signed-in, active user uploads their own picture
 *   DELETE /avatars/me          ... or removes it
 *   DELETE /avatars/<user id>   an administrator removes someone's picture
 *
 * These are the rules of the former storage policies: anyone may read; only
 * an active account may write or delete its own object; administrators may
 * delete any.
 */

export const MAX_AVATAR_BYTES = 7 * 1024 * 1024
const AVATAR_PATH = /^\/avatars\/([^/]+)$/

export function avatarKey(userId: string): string {
  return `${userId}/avatar`
}

// An R2 upload receives its own key. SQLite publishes its location only after R2 accepts the bytes.
export const PICTURE_OBJECT = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/(?:avatar|pictures\/[0-9a-f-]{36})$/

export function putNewPicture(bucket: Pick<GuardedBucket, 'put'>, key: string, bytes: ArrayBuffer, options: GuardedPutOptions) {
  return bucket.put(key, bytes, { ...options, onlyIf: { etagDoesNotMatch: '*' } })
}

export async function deleteRetiredPictures(env: AppEnv, keys: string[]): Promise<void> {
  if (!keys.length) return
  const cleanup = await backend(env, 'dataImportPictureCleanup', keys)
  const deleted = cleanup.filter(row => row.state === 'delete').map(row => row.object_key)
  const bucket = storage(env)
  if (deleted.length) await bucket.delete(deleted)
  // A PUT may still be in flight. Leaving an empty object at this unique key makes its
  // If-None-Match precondition fail, even if the uploader never returns to do cleanup.
  for (const row of cleanup) {
    if (row.state === 'cancel') await bucket.put(row.object_key, new ArrayBuffer(0), { customMetadata: { canceledUpload: '1' } })
  }
  await backend(env, 'dataImportPicturesDeleted', keys)
}

/** A failed publication may have reached SQLite even if its response was lost. */
export async function discardUpload(env: AppEnv, userId: string, key: string): Promise<void> {
  if (await backend(env, 'dataImportDiscardPicture', userId, key)) await deleteRetiredPictures(env, [key])
}

export async function retryPictureDeletes(env: AppEnv): Promise<number> {
  const keys = await backend(env, 'dataImportRetiredPictures')
  await deleteRetiredPictures(env, keys)
  return keys.length
}

/** Account removal includes any unreachable versions left by an interrupted upload. */
export async function deleteAccountPictures(env: AppEnv, userId: string): Promise<void> {
  const bucket = storage(env)
  let cursor: string | undefined
  do {
    const page: R2Objects = await bucket.list({ prefix: `${userId}/pictures/`, cursor })
    await deleteRetiredPictures(env, page.objects.filter(object => object.size > 0).map(object => object.key))
    cursor = page.truncated ? page.cursor : undefined
  } while (cursor)
  await deleteRetiredPictures(env, [avatarKey(userId)])
}

/** Identifies the image type from its leading bytes; the declared Content-Type is not trusted. */
export function sniffImageType(bytes: Uint8Array): 'image/png' | 'image/jpeg' | 'image/webp' | null {
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47
    && bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a) return 'image/png'
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg'
  if (bytes.length >= 12 && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46
    && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) return 'image/webp'
  return null
}

/** The answer while the day's free R2 reads are used up: the site shows initials instead. */
function storageLimitedPicture(request: Request, env: AppEnv): Response {
  return new Response(null, {
    status: 503,
    headers: { 'Cache-Control': 'no-store', 'Retry-After': '3600', 'X-Content-Type-Options': 'nosniff', ...corsHeaders(request, env) },
  })
}

async function readAvatar(request: Request, env: AppEnv, userId: string): Promise<Response> {
  const key = await backend(env, 'avatarLocation', userId)
  let object: R2ObjectBody | R2Object | null
  try {
    object = key ? await storage(env).get(key, { onlyIf: request.headers }) : null
  } catch (error) {
    if (error instanceof StorageLimitError) return storageLimitedPicture(request, env)
    throw error
  }
  const headers = new Headers({
    'Cache-Control': 'public, max-age=60',
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'; sandbox",
    'Cross-Origin-Resource-Policy': 'cross-origin',
    ...corsHeaders(request, env),
  })
  if (!object || !await backend(env, 'avatarOwnerExists', userId)) return new Response(null, { status: 404, headers })
  headers.set('ETag', object.httpEtag)
  headers.set('Content-Type', object.httpMetadata?.contentType ?? 'application/octet-stream')
  // With `onlyIf`, a failed precondition returns the object without a body.
  if (!('body' in object) || !(object.body instanceof ReadableStream)) return new Response(null, { status: 304, headers })
  return new Response(request.method === 'HEAD' ? null : object.body, { status: 200, headers })
}

async function uploadAvatar(request: Request, env: AppEnv): Promise<Response> {
  const token = bearerToken(request)
  const declared = Number(request.headers.get('Content-Length') ?? '0')
  if (Number.isFinite(declared) && declared > MAX_AVATAR_BYTES) return failure(request, env, 413, 'payload_too_large', 'Profile pictures must be 7 MB or smaller.')
  const upload = await backend(env, 'startAvatarUpload', token)
  if (upload.status === 401) return failure(request, env, 401, 'session_invalid', 'Your session has ended. Please sign in again.')
  if (upload.status === 403) return failure(request, env, 403, 'active_account_required', 'Your account cannot change its profile picture.')
  const { key, userId } = upload
  let buffer: ArrayBuffer
  try {
    buffer = await boundedBody(request, MAX_AVATAR_BYTES).arrayBuffer()
  } catch (error) {
    await backend(env, 'dataImportForgetUnsentPicture', key)
    throw error
  }
  const contentType = sniffImageType(new Uint8Array(buffer, 0, Math.min(buffer.byteLength, 16)))
  if (!contentType) {
    await backend(env, 'dataImportForgetUnsentPicture', key)
    if (!buffer.byteLength) return failure(request, env, 400, 'empty_file', 'The selected image is empty.')
    return failure(request, env, 415, 'unsupported_image', 'Use a PNG, JPEG, or WebP image.')
  }
  let stored: R2Object | null
  try {
    stored = await putNewPicture(storage(env), key, buffer, { httpMetadata: { contentType, cacheControl: 'public, max-age=60' }, uploader: userId })
  } catch (error) {
    // Refused before anything was sent to R2, so no write can still arrive at this key.
    if (error instanceof StorageLimitError) {
      await backend(env, 'dataImportForgetUnsentPicture', key)
      return error.reason === 'account_uploads'
        ? failure(request, env, 429, 'picture_upload_limit', 'You’ve changed your profile picture many times today. Try again tomorrow.')
        : failure(request, env, 503, 'storage_limit', 'Profile picture uploads are paused for now to stay within the free storage plan. Try again tomorrow.', { 'Retry-After': '3600' })
    }
    await discardUpload(env, userId, key)
    throw error
  }
  try {
    if (!stored) return failure(request, env, 409, 'upload_canceled', 'This upload was canceled. Please start a new upload.')
    const published = await backend(env, 'publishAvatar', token, userId, key)
    if (!published.accepted) {
      await discardUpload(env, userId, key)
      return failure(request, env, 403, 'picture_change_refused', 'You no longer have access to change this picture.')
    }
    if (published.previous) await deleteRetiredPictures(env, [published.previous])
    return json(request, env, 200, { uploaded: true })
  } catch (error) {
    await discardUpload(env, userId, key)
    throw error
  }
}

async function deleteAvatar(request: Request, env: AppEnv, target: string): Promise<Response> {
  const token = bearerToken(request)
  const access = await backend(env, 'access', token)
  if (!access) return failure(request, env, 401, 'session_invalid', 'Your session has ended. Please sign in again.')
  const own = target === 'me' || target === access.userId
  if (own ? !access.active : !access.admin) {
    return failure(request, env, 403, own ? 'active_account_required' : 'administrator_access_required', 'You cannot remove this profile picture.')
  }
  const userId = own ? access.userId : target
  const removed = await backend(env, 'publishAvatar', token, userId, null)
  if (!removed.accepted) return failure(request, env, 403, 'picture_change_refused', 'You no longer have access to change this picture.')
  if (removed.previous) await deleteRetiredPictures(env, [removed.previous])
  return json(request, env, 200, { removed: true })
}

export async function handleAvatars(request: Request, env: AppEnv, url: URL): Promise<Response | null> {
  const match = AVATAR_PATH.exec(url.pathname)
  if (!match) return null
  const target = match[1].toLowerCase()
  if (target !== 'me' && !isUuid(target)) return failure(request, env, 404, 'not_found', 'No such profile picture.')
  if (request.method === 'GET' || request.method === 'HEAD') {
    if (target === 'me') return failure(request, env, 404, 'not_found', 'No such profile picture.')
    return readAvatar(request, env, target)
  }
  if (request.method === 'PUT' && target === 'me') return uploadAvatar(request, env)
  if (request.method === 'DELETE') return deleteAvatar(request, env, target)
  return failure(request, env, 405, 'method_not_allowed', 'Unsupported method.', { Allow: 'GET, PUT, DELETE' })
}

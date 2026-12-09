import type { GuardedBucket } from '../storage/bucket'
import type { PublicScheduleShare } from './data'
import { PREVIEW_RENDERER_VERSION, previewSvg, renderPreviewPng } from './render'
import unavailablePreview from './unavailable-preview.png'

/**
 * Keeps the 1200x630 preview image within the Workers Free CPU budget.
 * Rendering costs far more than one request may spend, so:
 *
 * - Every unavailable share answers with `unavailable-preview.png`, built once
 *   by `scripts/render-unavailable-share-preview.mjs` and bundled as a Data
 *   module: nothing is rendered for unknown, revoked or malformed tokens.
 * - An available share is rendered once per distinct picture and stored in R2
 *   (`storage(env)`) under `share-previews/<sha256>.png`, where the hash
 *   covers the SVG and `PREVIEW_RENDERER_VERSION`. Later requests stream the
 *   stored file. The caller has already decided availability from the
 *   database, so revoking a link takes effect immediately.
 * - A daily cron job removes previews not written for 30 days.
 *
 * Profile pictures live at `<user uuid>/avatar`; the avatar routes accept
 * only a UUID (or `me`) as the first path segment, so they can neither read
 * nor write this prefix.
 */

export const PREVIEW_PREFIX = 'share-previews/'
export const PREVIEW_RETENTION_MS = 30 * 24 * 60 * 60 * 1000
/** Most stale previews removed per daily run. */
export const PREVIEW_PRUNE_LIMIT = 500
/** Listing pages read per daily run (1000 objects each), so the job stays bounded however large the prefix grows. */
const PREVIEW_PRUNE_MAX_PAGES = 10

export type PreviewPng = Uint8Array<ArrayBuffer>
export type PreviewRenderer = (share: PublicScheduleShare) => Promise<PreviewPng>

/** Where rendered previews are kept. In the Worker: `r2PreviewStore(storage(env))`. */
export interface PreviewStore {
  get(key: string): Promise<ReadableStream | PreviewPng | null>
  put(key: string, png: PreviewPng): Promise<void>
}

/** The R2 operations the daily cleanup needs. */
export interface PreviewBucket {
  list(options: { prefix: string; cursor?: string; limit?: number }): Promise<{ objects: { key: string; uploaded: Date }[]; truncated: boolean; cursor?: string }>
  delete(keys: string[]): Promise<void>
}

export function r2PreviewStore(bucket: Pick<GuardedBucket, 'get' | 'put'>): PreviewStore {
  return {
    get: async (key) => (await bucket.get(key))?.body ?? null,
    put: async (key, png) => { await bucket.put(key, png, { httpMetadata: { contentType: 'image/png' } }) },
  }
}

/** A fresh copy of the bundled generic image (a response body must not share the module's buffer). */
export function unavailablePreviewPng(): PreviewPng {
  return new Uint8Array(unavailablePreview.slice(0))
}

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('')
}

/** The storage key of a share's picture: it changes exactly when the picture would. */
export async function previewKey(share: PublicScheduleShare): Promise<string> {
  return `${PREVIEW_PREFIX}${await sha256Hex(`${PREVIEW_RENDERER_VERSION}\n${previewSvg(share)}`)}.png`
}

function logFailure(event: string, error: unknown, requestId: string | undefined): void {
  console.error(JSON.stringify({ event, request_id: requestId, error_name: error instanceof Error ? error.name : 'UnknownError' }))
}

/**
 * The PNG body for a share whose availability the caller has just checked.
 * Storage failures are logged (error name only) and fall back to rendering;
 * they never fail the request.
 */
export async function previewBody(
  share: PublicScheduleShare,
  options: { store?: PreviewStore; render?: PreviewRenderer; requestId?: string } = {},
): Promise<ReadableStream | PreviewPng> {
  if (!share.available) return unavailablePreviewPng()
  const render = options.render ?? renderPreviewPng
  const store = options.store
  if (!store) return render(share)

  let key: string | null = null
  try {
    key = await previewKey(share)
    const stored = await store.get(key)
    if (stored) return stored
  } catch (error) {
    logFailure('share_preview_read_failed', error, options.requestId)
  }
  const png = await render(share)
  if (key) {
    try {
      await store.put(key, png)
    } catch (error) {
      logFailure('share_preview_write_failed', error, options.requestId)
    }
  }
  return png
}

/**
 * Deletes stored previews not written for 30 days: at most 500 per run, from
 * at most ten listing pages. Never throws; returns what it did.
 */
export async function pruneStoredPreviews(bucket: PreviewBucket, now: number = Date.now()): Promise<{ scanned: number; deleted: number }> {
  const cutoff = now - PREVIEW_RETENTION_MS
  const stale: string[] = []
  let scanned = 0
  try {
    let cursor: string | undefined
    for (let page = 0; page < PREVIEW_PRUNE_MAX_PAGES && stale.length < PREVIEW_PRUNE_LIMIT; page += 1) {
      const listing = await bucket.list({ prefix: PREVIEW_PREFIX, cursor, limit: 1000 })
      for (const object of listing.objects) {
        scanned += 1
        if (object.key.startsWith(PREVIEW_PREFIX) && object.uploaded.getTime() < cutoff) stale.push(object.key)
        if (stale.length >= PREVIEW_PRUNE_LIMIT) break
      }
      if (!listing.truncated || !listing.cursor) break
      cursor = listing.cursor
    }
    if (stale.length > 0) await bucket.delete(stale)
    console.log(JSON.stringify({ event: 'share_previews_pruned', scanned, deleted: stale.length }))
    return { scanned, deleted: stale.length }
  } catch (error) {
    logFailure('share_preview_prune_failed', error, undefined)
    return { scanned, deleted: 0 }
  }
}

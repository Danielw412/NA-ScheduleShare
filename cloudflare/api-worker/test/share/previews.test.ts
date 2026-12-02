import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Envelope } from '../../src/backend'
import { CRON, runScheduled } from '../../src/cron'
import { handleShareRequest, type ShareOptions } from '../../src/routes/share'
import { genericShare, type PublicScheduleShare } from '../../src/share/data'
import {
  PREVIEW_PREFIX, PREVIEW_PRUNE_LIMIT, PREVIEW_RETENTION_MS, previewKey, pruneStoredPreviews, r2PreviewStore, unavailablePreviewPng,
} from '../../src/share/previews'
import { renderPreviewPng } from '../../src/share/render'
import { createFakeBucket, createWorkerHarness, type FakeBucket } from '../functions/support'

/**
 * The preview image within the CPU budget: unavailable shares get the
 * bundled generic PNG, available shares render once per distinct picture and
 * are then served from R2, and the database still decides availability on
 * every request.
 */

const TOKEN = '99300000-0000-4000-8000-000000000001'
const COMMITTED_PNG = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'src', 'share', 'unavailable-preview.png')

const visible: PublicScheduleShare = {
  available: true,
  schedule: [
    { day_type: 'A', period_number: 1, course_name: 'AP Statistics', academic_term: 'full_year' },
    { day_type: 'B', period_number: 3, course_name: 'English 11', academic_term: 'full_year' },
  ],
}

let bucket: FakeBucket
let current: unknown
let loadShare: ReturnType<typeof vi.fn<(token: string) => Promise<Envelope<unknown>>>>
let render: ReturnType<typeof vi.fn<typeof renderPreviewPng>>
let options: ShareOptions

beforeEach(() => {
  bucket = createFakeBucket()
  current = visible
  loadShare = vi.fn(async () => ({ ok: true as const, value: current }))
  render = vi.fn(renderPreviewPng)
  options = { siteUrl: 'https://app.example/', loadShare, previews: r2PreviewStore(bucket.bucket), renderPng: render }
})

afterEach(() => vi.restoreAllMocks())

async function image(path = `/share/${TOKEN}/image.png`, method = 'GET') {
  const request = new Request(`https://share.example${path}`, { method })
  const response = await handleShareRequest(request, new URL(request.url), options)
  if (!response) throw new Error('not a share path')
  return { response, bytes: new Uint8Array(await response.arrayBuffer()) }
}

function previewOperations() {
  return bucket.operations.filter((operation) => operation.includes(PREVIEW_PREFIX))
}

describe('the bundled generic preview', () => {
  it('is byte for byte a fresh render of the generic share (run scripts/render-unavailable-share-preview.mjs if this fails)', async () => {
    const committed = new Uint8Array(readFileSync(COMMITTED_PNG))
    expect(Buffer.from(await renderPreviewPng(genericShare)).equals(Buffer.from(committed))).toBe(true)
    expect(unavailablePreviewPng()).toEqual(committed)
  })

  it('answers unavailable, malformed and failed lookups without rendering or touching storage', async () => {
    const committed = new Uint8Array(readFileSync(COMMITTED_PNG))
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    current = { available: false, schedule: [] }
    const unavailable = await image()
    const malformed = await image('/share/not-a-token/image.png')
    loadShare.mockImplementationOnce(async () => { throw new TypeError('database unreachable') })
    const failed = await image()
    loadShare.mockImplementationOnce(async () => ({ ok: false, authenticated: false, error: { code: '22P02', message: 'bad', details: null, hint: null } }))
    const rejected = await image()

    for (const { response, bytes } of [unavailable, malformed, failed, rejected]) {
      expect(response.status).toBe(404)
      expect(response.headers.get('Content-Type')).toBe('image/png')
      expect(response.headers.get('Cache-Control')).toBe('no-store')
      expect(bytes).toEqual(committed)
    }
    expect(render).not.toHaveBeenCalled()
    expect(bucket.operations).toEqual([])
  })
})

describe('stored previews of available shares', () => {
  it('renders once for repeated requests and serves the stored picture afterwards, checking the database every time', async () => {
    const first = await image()
    const second = await image()
    const third = await image()

    expect(render).toHaveBeenCalledTimes(1)
    expect(loadShare).toHaveBeenCalledTimes(3)
    for (const { response } of [first, second, third]) {
      expect(response.status).toBe(200)
      expect(response.headers.get('Cache-Control')).toBe('no-store')
    }
    expect(second.bytes).toEqual(first.bytes)
    expect(third.bytes).toEqual(first.bytes)
    const key = await previewKey(visible)
    expect(key).toMatch(/^share-previews\/[0-9a-f]{64}\.png$/)
    expect(previewOperations()).toEqual([`get ${key}`, `put ${key}`, `get ${key}`, `get ${key}`])
  })

  it('renders again after the schedule changes, and stops serving the picture as soon as the link is revoked', async () => {
    await image()
    current = { ...visible, schedule: [...visible.schedule, { day_type: 'A', period_number: 4, course_name: 'Chemistry', academic_term: 'semester_1' }] }
    const changed = await image()
    await image()
    expect(render).toHaveBeenCalledTimes(2)
    expect(changed.response.status).toBe(200)
    expect(bucket.objects.size).toBe(2)

    current = { available: false, schedule: [] }
    const revoked = await image()
    expect(revoked.response.status).toBe(404)
    expect(revoked.bytes).toEqual(unavailablePreviewPng())
    expect(render).toHaveBeenCalledTimes(2)
  })

  it('keys previews by everything that changes the picture and nothing else', async () => {
    const reordered = { ...visible, schedule: [...visible.schedule].reverse() }
    const secondSemesterOnly = { ...visible, schedule: [...visible.schedule, { day_type: 'A' as const, period_number: 5, course_name: 'Physics', academic_term: 'semester_2' as const }] }
    expect(await previewKey(reordered)).toBe(await previewKey(visible))
    // Second-semester rows are not drawn, so they do not change the picture.
    expect(await previewKey(secondSemesterOnly)).toBe(await previewKey(visible))
    expect(await previewKey({ ...visible, schedule: [visible.schedule[0]] })).not.toBe(await previewKey(visible))
  })

  it('never renders or stores anything for HEAD', async () => {
    const head = await image(`/share/${TOKEN}/image.png`, 'HEAD')
    current = { available: false, schedule: [] }
    const headUnavailable = await image(`/share/${TOKEN}/image.png`, 'HEAD')

    expect(head.response.status).toBe(200)
    expect(headUnavailable.response.status).toBe(404)
    expect(head.bytes.byteLength).toBe(0)
    expect(headUnavailable.bytes.byteLength).toBe(0)
    expect(loadShare).toHaveBeenCalledTimes(2)
    expect(render).not.toHaveBeenCalled()
    expect(bucket.operations).toEqual([])
  })

  it('falls back to rendering when storage fails, without failing the request or logging the token', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    bucket.failing.add('get')
    bucket.failing.add('put')
    const unreadable = await image()
    expect(unreadable.response.status).toBe(200)
    expect(unreadable.bytes.subarray(1, 4)).toEqual(new TextEncoder().encode('PNG'))

    bucket.failing.delete('get')
    const unwritable = await image()
    expect(unwritable.response.status).toBe(200)
    expect(unwritable.bytes).toEqual(unreadable.bytes)
    expect(render).toHaveBeenCalledTimes(2)
    expect(bucket.objects.size).toBe(0)

    const events = errors.mock.calls.map(([line]) => String(line))
    expect(events.map((line) => JSON.parse(line).event)).toEqual(['share_preview_read_failed', 'share_preview_write_failed', 'share_preview_write_failed'])
    for (const line of events) expect(line).not.toContain(TOKEN)
  })
})

describe('stale preview cleanup', () => {
  const day = 24 * 60 * 60 * 1000
  const now = Date.parse('2026-11-27T09:17:00.000Z')

  it('deletes previews not written for 30 days and leaves fresh previews and profile pictures alone', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined)
    bucket.seed(`${PREVIEW_PREFIX}old.png`, new Date(now - PREVIEW_RETENTION_MS - 1))
    bucket.seed(`${PREVIEW_PREFIX}fresh.png`, new Date(now - 29 * day))
    bucket.seed('11111111-1111-4111-8111-111111111111/avatar', new Date(now - 400 * day))

    expect(await pruneStoredPreviews(bucket.bucket, now)).toEqual({ scanned: 2, deleted: 1 })
    expect([...bucket.objects.keys()].sort()).toEqual(['11111111-1111-4111-8111-111111111111/avatar', `${PREVIEW_PREFIX}fresh.png`])
  })

  it('removes at most 500 per run across listing pages', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined)
    for (let index = 0; index < 1200; index += 1) {
      bucket.seed(`${PREVIEW_PREFIX}${String(index).padStart(5, '0')}.png`, new Date(now - (index % 2 === 0 ? 40 : 1) * day))
    }
    expect(await pruneStoredPreviews(bucket.bucket, now)).toEqual({ scanned: 999, deleted: PREVIEW_PRUNE_LIMIT })
    expect(bucket.objects.size).toBe(700)
    expect(bucket.operations.filter((operation) => operation.startsWith('delete'))).toHaveLength(1)
    expect(await pruneStoredPreviews(bucket.bucket, now)).toEqual({ scanned: 700, deleted: 100 })
    expect(bucket.objects.size).toBe(600)
  })

  it('never throws when storage fails', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    bucket.seed(`${PREVIEW_PREFIX}old.png`, new Date(now - 40 * day))
    bucket.failing.add('list')
    await expect(pruneStoredPreviews(bucket.bucket, now)).resolves.toEqual({ scanned: 0, deleted: 0 })
    bucket.failing.delete('list')
    bucket.failing.add('delete')
    await expect(pruneStoredPreviews(bucket.bucket, now)).resolves.toEqual({ scanned: 1, deleted: 0 })
    expect(errors.mock.calls.map(([line]) => JSON.parse(String(line)).event)).toEqual(['share_preview_prune_failed', 'share_preview_prune_failed'])
  })

  it('runs as part of the daily cron schedule', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined)
    const harness = createWorkerHarness()
    harness.bucket.seed(`${PREVIEW_PREFIX}old.png`, new Date(Date.now() - 40 * day))
    harness.bucket.seed(`${PREVIEW_PREFIX}fresh.png`, new Date())
    await runScheduled(CRON.daily, harness.env)
    expect([...harness.bucket.objects.keys()]).toEqual([`${PREVIEW_PREFIX}fresh.png`])
  })
})

import { createHash } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Envelope } from '../../src/backend'
import { handleShareRequest, type ShareOptions } from '../../src/routes/share'
import { previewPeriodLabel, renderPreviewPng } from '../../src/share/render'

const TOKEN = '99300000-0000-4000-8000-000000000001'
const SITE_URL = 'https://app.example/NA-ScheduleShare/'

afterEach(() => vi.restoreAllMocks())

/** A fake of the anonymous `get_public_schedule_share` database call. */
function fakeShare(value: unknown) {
  const loadShare = vi.fn(async (): Promise<Envelope<unknown>> => ({ ok: true, value }))
  return { loadShare, options: { siteUrl: SITE_URL, loadShare } satisfies ShareOptions }
}

function share(path: string, options: ShareOptions, init?: RequestInit) {
  const request = new Request(`https://share.example${path}`, init)
  return handleShareRequest(request, new URL(request.url), options)
}

function expectValidPreviewPng(bytes: Uint8Array) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)

  expect(bytes.byteLength).toBeGreaterThan(0)
  expect([...bytes.subarray(0, 8)]).toEqual([137, 80, 78, 71, 13, 10, 26, 10])
  expect(new TextDecoder().decode(bytes.subarray(12, 16))).toBe('IHDR')
  expect(view.getUint32(16)).toBe(1200)
  expect(view.getUint32(20)).toBe(630)
  expect(new TextDecoder().decode(bytes.subarray(-8, -4))).toBe('IEND')
}

describe('schedule share HTML', () => {
  it('returns raw Open Graph and Twitter metadata in the initial response', async () => {
    const { loadShare, options } = fakeShare({
      available: true,
      schedule: [{ day_type: 'A', period_number: 2, course_name: 'Biology <script>', academic_term: 'full_year' }],
      email: 'student@example.com',
      owner_id: 'private-user-id',
      owner_name: 'Private Student',
    })
    const response = await share(`/share/${TOKEN}`, options)
    const html = await response?.text()

    expect(response?.status).toBe(200)
    expect(response?.headers.get('Content-Type')).toContain('text/html')
    expect(response?.headers.get('Cache-Control')).toBe('no-store')
    const contentSecurityPolicy = response?.headers.get('Content-Security-Policy') ?? ''
    expect(contentSecurityPolicy).toContain("frame-ancestors 'none'")
    expect(contentSecurityPolicy).not.toContain("'unsafe-inline'")
    const nonce = contentSecurityPolicy.match(/'nonce-([^']+)'/)?.[1]
    expect(nonce).toBeTruthy()
    expect(html).toContain(`<script nonce="${nonce}">`)
    expect(response?.headers.get('Permissions-Policy')).toContain('camera=()')
    expect(response?.headers.get('X-Frame-Options')).toBe('DENY')
    expect(html).toContain('<title>My Schedule | NA ScheduleShare</title>')
    expect(html).toContain('<meta property="og:title" content="My Schedule | NA ScheduleShare">')
    expect(html).toContain('<meta property="og:description"')
    expect(html).toContain(`<meta property="og:url" content="https://share.example/share/${TOKEN}">`)
    expect(html).toContain(`<meta property="og:image" content="https://share.example/share/${TOKEN}/image.png">`)
    expect(html).toContain('<meta name="twitter:card" content="summary_large_image">')
    expect(html).toContain(`window.location.replace("https://app.example/NA-ScheduleShare/#/share/${TOKEN}")`)
    expect(html).toContain(`href="https://app.example/NA-ScheduleShare/#/share/${TOKEN}"`)
    expect(html).not.toContain('student@example.com')
    expect(html).not.toContain('private-user-id')
    expect(html).not.toContain('Private Student')
    expect(html).not.toContain('Biology')
    expect(html).not.toContain('<ul>')
    expect(loadShare).toHaveBeenCalledWith(TOKEN)
  })

  it('renders the exact page markup of the former share Worker', async () => {
    const { options } = fakeShare({ available: false, schedule: [] })
    vi.spyOn(crypto, 'randomUUID').mockReturnValue('00000000-1111-4222-8333-444444444444')
    const response = await share(`/share/${TOKEN}`, options)

    expect(response?.headers.get('Content-Security-Policy')).toBe("default-src 'none'; script-src 'nonce-00000000111142228333444444444444'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'")
    expect(await response?.text()).toBe(`<!doctype html>
<html lang="en"><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow,noarchive">
<title>Schedule unavailable | NA ScheduleShare</title>
<meta name="description" content="This shared schedule link is invalid, disabled, or no longer available.">
<meta property="og:type" content="website">
<meta property="og:title" content="Schedule unavailable | NA ScheduleShare">
<meta property="og:description" content="This shared schedule link is invalid, disabled, or no longer available.">
<meta property="og:url" content="https://share.example/share/${TOKEN}">
<meta property="og:image" content="https://share.example/share/${TOKEN}/image.png">
<meta property="og:image:width" content="1200">
<meta property="og:image:height" content="630">
<meta property="og:image:type" content="image/png">
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:title" content="Schedule unavailable | NA ScheduleShare">
<meta name="twitter:description" content="This shared schedule link is invalid, disabled, or no longer available.">
<meta name="twitter:image" content="https://share.example/share/${TOKEN}/image.png">
<script nonce="00000000111142228333444444444444">window.location.replace("https://app.example/NA-ScheduleShare/#/share/${TOKEN}")</script>
</head><body><p>Opening ScheduleShare… <a href="https://app.example/NA-ScheduleShare/#/share/${TOKEN}">Continue to the shared schedule</a>.</p></body></html>`)
  })

  it('returns the same safe generic page for private, disabled, and invalid links', async () => {
    const { loadShare, options } = fakeShare({ available: false, owner_name: null, schedule: [] })
    const privateResponse = await share(`/share/${TOKEN}`, options)
    const invalidResponse = await share('/share/not-a-token', options)
    const privateHtml = await privateResponse?.text()
    const invalidHtml = await invalidResponse?.text()

    expect(privateResponse?.status).toBe(404)
    expect(invalidResponse?.status).toBe(404)
    expect(privateHtml).toContain(`/#/share/${TOKEN}`)
    expect(invalidHtml).toContain('/#/share/not-a-token')
    expect(privateHtml).toContain('Schedule unavailable | NA ScheduleShare')
    expect(invalidHtml).toContain('Schedule unavailable | NA ScheduleShare')
    expect(privateHtml).not.toContain('course_name')
    // The malformed token never reached the database.
    expect(loadShare).toHaveBeenCalledTimes(1)
  })

  it('answers a backend error and a thrown call with the generic page, without logging the token', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const failing: ShareOptions = {
      siteUrl: SITE_URL,
      loadShare: async () => ({ ok: false, authenticated: false, error: { code: '22P02', message: `invalid input syntax for type uuid: "${TOKEN}"`, details: null, hint: null } }),
    }
    const throwing: ShareOptions = { siteUrl: SITE_URL, loadShare: async () => { throw new TypeError(`boom ${TOKEN}`) } }

    const rejected = await share(`/share/${TOKEN}`, failing)
    const crashed = await share(`/share/${TOKEN}`, throwing)

    for (const response of [rejected, crashed]) {
      expect(response?.status).toBe(404)
      expect(await response?.text()).toContain('Schedule unavailable | NA ScheduleShare')
    }
    expect(errors).toHaveBeenCalledTimes(2)
    for (const [line] of errors.mock.calls) {
      expect(String(line)).not.toContain(TOKEN)
      expect(JSON.parse(String(line))).toMatchObject({ event: 'public_schedule_fetch_failed' })
    }
  })

  it('looks up the lower-case token, as the former Worker did', async () => {
    const { loadShare, options } = fakeShare({ available: false, schedule: [] })
    await share(`/share/${TOKEN.toUpperCase()}`, options)
    expect(loadShare).toHaveBeenCalledWith(TOKEN)
  })

  it('falls back to the known site URL when SITE_URL is not HTTP or HTTPS', async () => {
    const { options } = fakeShare({ available: false, schedule: [] })
    const response = await share(`/share/${TOKEN}`, { ...options, siteUrl: 'javascript:alert(1)' })
    const html = await response?.text()

    expect(html).toContain(`https://danielw412.github.io/NA-ScheduleShare/#/share/${TOKEN}`)
    expect(html).not.toContain('javascript:')
  })

  it('fails closed instead of returning a partial schedule when a row is malformed', async () => {
    const { options } = fakeShare({
      available: true,
      schedule: [
        { day_type: 'A', period_number: 1, course_name: 'Biology', academic_term: 'full_year' },
        { day_type: 'invalid', period_number: 2, course_name: 'English', academic_term: 'full_year' },
      ],
    })

    const response = await share(`/share/${TOKEN}`, options)
    const html = await response?.text()

    expect(response?.status).toBe(404)
    expect(html).toContain('Schedule unavailable | NA ScheduleShare')
    expect(html).not.toContain('Biology')
  })

  it('rejects unexpectedly large share payloads and too many rows before using them', async () => {
    const row = { day_type: 'A', period_number: 1, course_name: 'Biology', academic_term: 'full_year' }
    const large = fakeShare({ available: true, schedule: [row], padding: 'x'.repeat(128 * 1024) })
    const many = fakeShare({ available: true, schedule: Array.from({ length: 55 }, () => row) })

    for (const { options } of [large, many]) {
      const response = await share(`/share/${TOKEN}`, options)
      expect(response?.status).toBe(404)
      expect(await response?.text()).toContain('Schedule unavailable | NA ScheduleShare')
    }
  })

  it('answers other methods with 405 and HEAD without a body', async () => {
    const { loadShare, options } = fakeShare({ available: false, schedule: [] })
    const post = await share(`/share/${TOKEN}`, options, { method: 'POST' })
    expect(post?.status).toBe(405)
    expect(post?.headers.get('Allow')).toBe('GET, HEAD')
    expect(loadShare).not.toHaveBeenCalled()

    const head = await share(`/share/${TOKEN}`, options, { method: 'HEAD' })
    expect(head?.status).toBe(404)
    expect(await head?.text()).toBe('')
  })

  it('ignores paths outside /share/<token>', async () => {
    const { options } = fakeShare({ available: false, schedule: [] })
    expect(await share(`/share/${TOKEN}/other`, options)).toBeNull()
    expect(await share(`/rpc/get_public_schedule_share`, options)).toBeNull()
  })
})

describe('schedule preview image', () => {
  it('returns a public 1200 × 630 PNG for a visible schedule', async () => {
    const { options } = fakeShare({
      available: true,
      schedule: [
        { day_type: 'A', period_number: 1, course_name: 'AP Statistics', academic_term: 'full_year' },
        { day_type: 'B', period_number: 3, course_name: 'English 11', academic_term: 'full_year' },
        { day_type: 'A', period_number: 9, course_name: 'Robotics', academic_term: 'semester_1' },
      ],
    })
    const response = await share(`/share/${TOKEN}/image.png`, options)
    const bytes = new Uint8Array(await response!.arrayBuffer())

    expect(response?.status).toBe(200)
    expect(response?.headers.get('Content-Type')).toBe('image/png')
    expect(response?.headers.get('Cache-Control')).toBe('no-store')
    expectValidPreviewPng(bytes)
  })

  it('returns the same 404 PNG for an unavailable schedule and a malformed token', async () => {
    const { options } = fakeShare({ available: false, schedule: [] })
    const unavailable = await share(`/share/${TOKEN}/image.png`, options)
    const malformed = await share('/share/not-a-token/image.png', options)
    const unavailableBytes = new Uint8Array(await unavailable!.arrayBuffer())
    const malformedBytes = new Uint8Array(await malformed!.arrayBuffer())

    expect(unavailable?.status).toBe(404)
    expect(malformed?.status).toBe(404)
    expect(unavailable?.headers.get('Content-Type')).toBe('image/png')
    expectValidPreviewPng(unavailableBytes)
    expect(malformedBytes).toEqual(unavailableBytes)
  })

  it('renders the same PNG bytes as the former share Worker', async () => {
    // Hashes of the former Worker's output for the same inputs (verified equal when the renderer was moved).
    const visible = {
      available: true,
      schedule: [
        { day_type: 'A' as const, period_number: 1, course_name: 'AP Statistics', academic_term: 'full_year' as const },
        { day_type: 'B' as const, period_number: 3, course_name: 'English 11 & <Honors>', academic_term: 'full_year' as const },
        { day_type: 'A' as const, period_number: 9, course_name: 'Robotics', academic_term: 'semester_1' as const },
        { day_type: 'A' as const, period_number: 2, course_name: 'Introduction to Artificial Intelligence and Machine Learning', academic_term: 'full_year' as const },
      ],
    }
    expect(createHash('sha256').update(await renderPreviewPng(visible)).digest('hex'))
      .toBe('19e23b1d1e3a0a8af0c38b16785a6f1373f5ac8ad2b1d5b9fcb13a9e7663f753')
    expect(createHash('sha256').update(await renderPreviewPng({ available: false, schedule: [] })).digest('hex'))
      .toBe('ca41669d022a0aa6822859e806f47b33a54ddba79b41a79b32c841db9a45abf3')
  })

  it('renders the first-semester course for period 9 and excludes semester 2', () => {
    const rows = [
      { day_type: 'A' as const, period_number: 9, course_name: 'Robotics', academic_term: 'semester_1' as const },
      { day_type: 'A' as const, period_number: 9, course_name: 'Calculus', academic_term: 'semester_2' as const },
    ]

    expect(previewPeriodLabel(rows, 'A', 9)).toBe('Robotics')
  })

  it('truncates long course names with an ellipsis', () => {
    const courseName = 'Introduction to Artificial Intelligence and Machine Learning'
    const rows = [
      { day_type: 'A' as const, period_number: 2, course_name: courseName, academic_term: 'full_year' as const },
    ]
    const label = previewPeriodLabel(rows, 'A', 2)

    expect(label).toMatch(/…$/)
    expect(label.length).toBeLessThan(courseName.length)
  })
})

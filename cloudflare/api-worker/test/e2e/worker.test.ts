import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, test } from 'vitest'
import { unstable_startWorker } from 'wrangler'
import { createPasswordKey, derivePasswordKey } from '../../../../src/lib/api/password'

/**
 * End-to-end tests in the real Workers runtime (local workerd): the bundled
 * Worker, a real SQLite-backed Durable Object, R2 and the rate limiter.
 * Everything else is tested on Node; this file exists to catch what only the
 * real runtime shows (SQL the Durable Object rejects, binding behaviour,
 * serialization across the Durable Object boundary).
 */

const here = dirname(fileURLToPath(import.meta.url))
const ORIGIN = 'http://localhost:5173'
const SERVICE_KEY = 'e2e-service-key'

type Worker = Awaited<ReturnType<typeof unstable_startWorker>>
let worker: Worker

beforeAll(async () => {
  worker = await unstable_startWorker({
    config: join(here, '..', '..', 'wrangler.toml'),
    env: 'staging',
    bindings: {
      AUTH_HASH_KEY: { type: 'plain_text', value: 'e2e-hash-key' },
      SERVICE_API_KEY: { type: 'plain_text', value: SERVICE_KEY },
      GEMINI_API_KEY: { type: 'plain_text', value: 'local-test' },
      SCREENSHOT_IMPORT_ENABLED: { type: 'plain_text', value: 'on' },
    },
    dev: {
      persist: false,
      logLevel: 'error',
      server: { port: 0 },
      inspector: false,
      watch: false,
    },
  })
  await worker.ready
}, 120_000)

afterAll(async () => {
  await worker?.dispose()
})

async function call(path: string, init: { method?: string; token?: string; body?: unknown; headers?: Record<string, string>; raw?: Uint8Array<ArrayBuffer> } = {}) {
  const headers: Record<string, string> = { Origin: ORIGIN, ...init.headers }
  if (init.token) headers.Authorization = `Bearer ${init.token}`
  if (init.body !== undefined) headers['Content-Type'] = 'application/json'
  const response = await worker.fetch(`http://api.test${path}`, {
    method: init.method ?? (init.body !== undefined || init.raw !== undefined ? 'POST' : 'GET'),
    headers,
    body: init.raw ? init.raw.buffer : init.body !== undefined ? JSON.stringify(init.body) : undefined,
  })
  const text = await response.text()
  let json: unknown
  try {
    json = text ? JSON.parse(text) : null
  } catch {
    json = text
  }
  return { status: response.status, headers: response.headers, json: json as Record<string, unknown> & unknown[] }
}

/** Signs up the way the site does: the password stays here, only the derived key is sent. */
async function signUpWithPassword(email: string, password: string) {
  return call('/auth/signup', { body: { email, password_key: await createPasswordKey(password) } })
}

/** Signs in the way the site does: fetch the salt, derive the key, present it. */
async function signInWithPassword(email: string, password: string) {
  const params = await call('/auth/password/params', { body: { email } })
  expect(params.status).toBe(200)
  return call('/auth/signin', { body: { email, password_key: await derivePasswordKey(password, String(params.json.salt)) } })
}

describe('the Worker in workerd', () => {
  test('streams multipart uploads to the media object and enforces the per-image limit there', async () => {
    const upload = new FormData()
    upload.set('images', new Blob([new Uint8Array(10 * 1024 * 1024 + 1)], { type: 'image/png' }), 'schedule.png')
    upload.set('import_id', crypto.randomUUID())
    const multipart = new Response(upload)
    const response = await worker.fetch('http://api.test/functions/schedule-import', {
      method: 'POST',
      headers: { Origin: ORIGIN, 'Content-Type': multipart.headers.get('Content-Type')! },
      body: await multipart.arrayBuffer(),
    })
    expect(response.status).toBe(413)
    expect(await response.json()).toMatchObject({ error: 'image_too_large' })
    expect(response.headers.get('Access-Control-Allow-Origin')).toBe(ORIGIN)
  })

  test('renders a new share preview in the media object and checks access again after revocation', async () => {
    const signup = await signUpWithPassword('preview@example.com', 'Correct-Horse-9')
    const token = String(signup.json.access_token)
    const enroll = await call('/rpc/create_class_and_enroll', { token, body: {
      p_course_name_id: 'b343cb31-523f-469a-801f-c36b32e2e0aa', p_new_course_name: null,
      p_teacher_last_name: 'Smith', p_academic_term: 'full_year', p_is_double_period: false,
      p_meeting_slots: [{ day_type: 'A', period_number: 3 }, { day_type: 'B', period_number: 3 }],
      p_confirmed_no_course_match: false,
    } })
    expect(enroll.status).toBe(200)
    const shared = await call('/rpc/get_or_create_schedule_share', { token, body: {} })
    const url = `http://api.test/share/${shared.json}/image.png`
    const cold = await worker.fetch(url)
    expect(cold.status).toBe(200)
    const png = new Uint8Array(await cold.arrayBuffer())
    expect(Array.from(png.subarray(0, 8))).toEqual([137, 80, 78, 71, 13, 10, 26, 10])
    const warm = await worker.fetch(url)
    expect(new Uint8Array(await warm.arrayBuffer())).toEqual(png)
    expect((await call('/rpc/revoke_schedule_share', { token, body: {} })).status).toBe(200)
    const revoked = await worker.fetch(url)
    expect(revoked.status).toBe(404)
    expect(new Uint8Array(await revoked.arrayBuffer())).not.toEqual(png)
  })
  test('applies every migration in a real Durable Object and serves the health check', async () => {
    const health = await call('/health')
    expect(health.status).toBe(200)
    // The first database call constructs the Durable Object, which runs the migrations (schema and seed).
    const statistic = await call('/rpc/get_homepage_layout', { body: {} })
    expect(statistic.status).toBe(200)
  })

  test('sign-up, RPC as that user, sign-out, and rejection of the ended session', async () => {
    const signUp = await signUpWithPassword('e2e@example.com', 'Correct-Horse-9')
    expect(signUp.status).toBe(200)
    // A password is never accepted in place of the derived key.
    expect(await call('/auth/signup', { body: { email: 'plain@example.com', password: 'Correct-Horse-9' } })).toMatchObject({ status: 400, json: { code: 'validation_failed' } })
    expect(await call('/auth/signin', { body: { email: 'e2e@example.com', password: 'Correct-Horse-9' } })).toMatchObject({ status: 400, json: { code: 'invalid_credentials' } })
    const token = String(signUp.json.access_token)
    expect(token).toMatch(/^ss_/)
    expect(signUp.headers.get('Access-Control-Allow-Origin')).toBe(ORIGIN)

    const state = await call('/rpc/get_my_account_state', { token, body: {} })
    expect(state).toMatchObject({ status: 200, json: [{ suspended: false, suspension_reason: null, deleted: false }] })

    const onboarding = await call('/rpc/complete_onboarding', { token, body: { p_full_name: 'e2e student', p_grade: 10, p_privacy_setting: 'school' } })
    expect(onboarding.status).toBe(200)
    const profile = await call('/rpc/get_my_profile', { token, body: {} })
    expect(profile.json).toMatchObject({ full_name: 'E2e Student', grade: 10, onboarding_completed: true })

    // Contract errors keep their code and message across the Durable Object boundary and map to 4xx.
    const refused = await call('/rpc/complete_onboarding', { token, body: { p_full_name: 'E2e Student', p_grade: 11, p_privacy_setting: 'school' } })
    expect(refused).toMatchObject({ status: 403, json: { code: '42501', message: 'grade_changes_require_administrator' } })
    const unknown = await call('/rpc/no_such_function', { token, body: {} })
    expect(unknown).toMatchObject({ status: 404, json: { code: 'PGRST202' } })
    const anonymous = await call('/rpc/get_my_account_state', { body: {} })
    expect(anonymous).toMatchObject({ status: 401, json: { code: '42501' } })

    const wrongPassword = await signInWithPassword('e2e@example.com', 'Wrong-Password-1')
    expect(wrongPassword).toMatchObject({ status: 400, json: { code: 'invalid_credentials' } })
    const unknownAccount = await signInWithPassword('nobody@example.com', 'Correct-Horse-9')
    expect(unknownAccount).toMatchObject({ status: 400, json: { code: 'invalid_credentials' } })
    const signIn = await signInWithPassword('E2E@example.com', 'Correct-Horse-9')
    expect(signIn.status).toBe(200)

    expect((await call('/auth/signout', { method: 'POST', token })).status).toBe(200)
    expect(await call('/rpc/get_my_account_state', { token, body: {} })).toMatchObject({ status: 401, json: { code: 'session_invalid' } })
    expect((await call('/auth/user', { token: String(signIn.json.access_token) })).status).toBe(401)
  })

  test('profile pictures: content is sniffed, only the owner writes, anyone reads', async () => {
    const signUp = await signUpWithPassword('avatar@example.com', 'Correct-Horse-9')
    const token = String(signUp.json.access_token)
    const userId = String((signUp.json.user as { id: string }).id)
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0])

    const notAnImage = await call('/avatars/me', { method: 'PUT', token, raw: new Uint8Array(new TextEncoder().encode('<script>alert(1)</script>')), headers: { 'Content-Type': 'image/png' } })
    expect(notAnImage).toMatchObject({ status: 415, json: { code: 'unsupported_image' } })
    expect((await call('/avatars/me', { method: 'PUT', raw: png })).status).toBe(401)
    expect((await call('/avatars/me', { method: 'PUT', token, raw: png })).status).toBe(200)

    const read = await worker.fetch(`http://api.test/avatars/${userId}`)
    expect(read.status).toBe(200)
    expect(read.headers.get('Content-Type')).toBe('image/png')
    expect(new Uint8Array(await read.arrayBuffer())).toEqual(png)
    const cached = await worker.fetch(`http://api.test/avatars/${userId}`, { headers: { 'If-None-Match': read.headers.get('ETag') ?? '' } })
    expect(cached.status).toBe(304)
    await cached.arrayBuffer()

    // A non-administrator cannot remove someone else's picture.
    const other = await signUpWithPassword('other@example.com', 'Correct-Horse-9')
    expect((await call(`/avatars/${userId}`, { method: 'DELETE', token: String(other.json.access_token) })).status).toBe(403)
    expect((await call('/avatars/me', { method: 'DELETE', token })).status).toBe(200)
    const gone = await worker.fetch(`http://api.test/avatars/${userId}`)
    expect(gone.status).toBe(404)
    await gone.arrayBuffer()
  })

  test('share links: unavailable links get the bundled generic image and page, never cached', async () => {
    const committed = new Uint8Array(readFileSync(join(here, '..', '..', 'src', 'share', 'unavailable-preview.png')))
    for (const path of ['/share/99300000-0000-4000-8000-0000000000ff/image.png', '/share/not-a-token/image.png']) {
      const image = await worker.fetch(`http://api.test${path}`)
      expect(image.status).toBe(404)
      expect(image.headers.get('Content-Type')).toBe('image/png')
      expect(image.headers.get('Cache-Control')).toBe('no-store')
      expect(new Uint8Array(await image.arrayBuffer())).toEqual(committed)
    }
    const head = await worker.fetch('http://api.test/share/99300000-0000-4000-8000-0000000000ff/image.png', { method: 'HEAD' })
    expect(head.status).toBe(404)
    expect((await head.arrayBuffer()).byteLength).toBe(0)
    const page = await worker.fetch('http://api.test/share/99300000-0000-4000-8000-0000000000ff')
    expect(page.status).toBe(404)
    expect(page.headers.get('Cache-Control')).toBe('no-store')
    expect(await page.text()).toContain('Schedule unavailable | NA ScheduleShare')
  })

  test('delete-account removes the caller, their picture and every session across the Durable Object and R2', async () => {
    const signUp = await signUpWithPassword('leaving@example.com', 'Correct-Horse-9')
    const token = String(signUp.json.access_token)
    const userId = String((signUp.json.user as { id: string }).id)
    const second = await signInWithPassword('leaving@example.com', 'Correct-Horse-9')
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0])
    expect((await call('/avatars/me', { method: 'PUT', token, raw: png })).status).toBe(200)

    expect(await call('/functions/delete-account', { token, body: { confirmation: 'delete' } })).toMatchObject({ status: 400, json: { error: 'confirmation_required' } })
    const deleted = await call('/functions/delete-account', { token, body: { confirmation: 'DELETE' } })
    expect(deleted).toMatchObject({ status: 200, json: { deleted: true, removed_profile_picture: true } })

    const picture = await worker.fetch(`http://api.test/avatars/${userId}`)
    expect(picture.status).toBe(404)
    await picture.arrayBuffer()
    expect((await call('/auth/user', { token })).status).toBe(401)
    expect((await call('/auth/user', { token: String(second.json.access_token) })).status).toBe(401)
    expect(await call('/functions/site-reset-preview', { token: String(second.json.access_token), body: {} })).toMatchObject({ status: 401 })
  })

  test('origins that are not configured get no CORS grant, and preflight answers without touching the database', async () => {
    const foreign = await worker.fetch('http://api.test/health', { headers: { Origin: 'https://evil.example' } })
    expect(foreign.headers.get('Access-Control-Allow-Origin')).toBeNull()
    await foreign.arrayBuffer()
    const preflight = await worker.fetch('http://api.test/rpc/get_my_account_state', {
      method: 'OPTIONS', headers: { Origin: ORIGIN, 'Access-Control-Request-Method': 'POST' },
    })
    expect(preflight.status).toBe(204)
    expect(preflight.headers.get('Access-Control-Allow-Headers')).toContain('authorization')
    await preflight.arrayBuffer()
  })
})

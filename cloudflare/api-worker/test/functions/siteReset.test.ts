import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { handleSiteReset, SITE_RESET_CONFIRMATION, type SiteResetDependencies } from '../../src/functions/siteReset/core'
import { MAX_STORAGE_LIST_PAGES } from '../../src/functions/siteReset'
import { handleFunctions } from '../../src/routes/functions'
import { putNewPicture, retryPictureDeletes } from '../../src/routes/avatars'
import { createWorkerHarness, type WorkerHarness } from './support'

/**
 * `POST /functions/site-reset` and `POST /functions/site-reset-preview`: the
 * original Edge Function's tests on the core, then the routes against the
 * real database and a fake R2 bucket.
 */

const USER_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const ORIGIN = 'https://app.example'

function dependencies(): SiteResetDependencies {
  return {
    verifyAccess: vi.fn(async () => ({ userId: USER_ID, superAdmin: true })),
    listStoredFiles: vi.fn(async () => ({ profilePictures: [`${USER_ID}/avatar`], previews: ['share-previews/a.png'] })),
    deleteStoredFiles: vi.fn(async () => undefined),
    resetDatabase: vi.fn(async () => ({ accounts: 1, classes: 2 })),
  }
}

describe('site-reset core (ported from the Edge Function)', () => {
  it('deletes stored files before the atomic database reset', async () => {
    const deps = dependencies()
    const result = await handleSiteReset({ token: 'verified-token', body: { confirmation: SITE_RESET_CONFIRMATION } }, deps)
    expect(result).toEqual({ status: 200, body: { reset: true, deleted: { accounts: 1, classes: 2 }, removed_profile_pictures: 1 } })
    expect(deps.verifyAccess).toHaveBeenCalledWith('verified-token')
    expect(deps.deleteStoredFiles).toHaveBeenCalledWith([`${USER_ID}/avatar`, 'share-previews/a.png'])
    expect(vi.mocked(deps.deleteStoredFiles).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(deps.resetDatabase).mock.invocationCallOrder[0])
    expect(deps.resetDatabase).toHaveBeenCalledWith(USER_ID, SITE_RESET_CONFIRMATION)
  })

  it('rejects an incorrect or missing confirmation before any check or deletion', async () => {
    const deps = dependencies()
    for (const body of [{ confirmation: 'RESET' }, undefined, null, ['x']]) {
      expect(await handleSiteReset({ token: 'verified-token', body }, deps))
        .toEqual({ status: 400, body: { error: 'confirmation_required', message: `Type ${SITE_RESET_CONFIRMATION} exactly to continue.` } })
    }
    expect(deps.verifyAccess).not.toHaveBeenCalled()
    expect(deps.deleteStoredFiles).not.toHaveBeenCalled()
    expect(deps.resetDatabase).not.toHaveBeenCalled()
  })

  it('rejects accounts without protected access and signed-out callers', async () => {
    const deps = dependencies()
    vi.mocked(deps.verifyAccess).mockResolvedValue({ userId: USER_ID, superAdmin: false })
    expect(await handleSiteReset({ token: 'verified-token', body: { confirmation: SITE_RESET_CONFIRMATION } }, deps))
      .toEqual({ status: 403, body: { error: 'protected_access_required', message: 'This account cannot reset the website.' } })
    vi.mocked(deps.verifyAccess).mockResolvedValue(null)
    expect((await handleSiteReset({ token: 'ended', body: { confirmation: SITE_RESET_CONFIRMATION } }, deps)).status).toBe(401)
    expect((await handleSiteReset({ token: null, body: { confirmation: SITE_RESET_CONFIRMATION } }, deps)).status).toBe(401)
    expect(deps.listStoredFiles).not.toHaveBeenCalled()
    expect(deps.resetDatabase).not.toHaveBeenCalled()
  })

  it('does not reset the database when storage cleanup fails', async () => {
    for (const failing of ['listStoredFiles', 'deleteStoredFiles'] as const) {
      const deps = dependencies()
      deps.onFailure = vi.fn()
      vi.mocked(deps[failing]).mockRejectedValue(new Error('storage unavailable'))
      expect(await handleSiteReset({ token: 'verified-token', body: { confirmation: SITE_RESET_CONFIRMATION } }, deps))
        .toEqual({ status: 500, body: { error: 'site_reset_failed', message: 'The website reset did not complete. Contact the site owner before trying again.' } })
      expect(deps.resetDatabase).not.toHaveBeenCalled()
      expect(deps.onFailure).toHaveBeenCalledWith(failing === 'listStoredFiles' ? 'list_files' : 'delete_files', expect.any(Error))
    }
  })
})

describe('site-reset routes', () => {
  let harness: WorkerHarness
  const context = { waitUntil: () => undefined, passThroughOnException: () => undefined, props: {} } as unknown as ExecutionContext

  beforeEach(() => {
    harness = createWorkerHarness()
    vi.spyOn(console, 'log').mockImplementation(() => undefined)
  })
  afterEach(() => vi.restoreAllMocks())

  function post(name: string, init: { token?: string; body?: unknown } = {}) {
    const headers: Record<string, string> = { Origin: ORIGIN, 'Content-Type': 'application/json' }
    if (init.token) headers.Authorization = `Bearer ${init.token}`
    const request = new Request(`https://api.example/functions/${name}`, {
      method: 'POST', headers, body: init.body === undefined ? undefined : JSON.stringify(init.body),
    })
    return handleFunctions(request, harness.env, new URL(request.url), context)
  }

  function superAdmin() {
    const owner = harness.user('owner@example.com', { admin: true })
    harness.db.run('INSERT INTO super_admins (user_id) VALUES (?)', owner.userId)
    return owner
  }

  function populateStorage(userIds: string[]) {
    for (const userId of userIds) harness.bucket.seed(`${userId}/avatar`)
    harness.bucket.seed('share-previews/0123.png')
    harness.bucket.seed('share-previews/4567.png')
    harness.bucket.seed('notes/keep.txt')
  }

  function accounts() {
    return harness.db.value<number>('SELECT count(*) FROM auth_users') ?? 0
  }

  it('previews the reset with the real profile-picture count', async () => {
    const owner = superAdmin()
    const student = harness.user('student@example.com')
    populateStorage([owner.userId, student.userId])

    const response = await post('site-reset-preview', { token: owner.token, body: {} })
    expect(response?.status).toBe(200)
    const rows = await response?.json() as Record<string, unknown>[]
    expect(rows).toEqual([expect.objectContaining({ accounts: 1, profiles: 2, profile_pictures: 2, classes: 0 })])
    expect(Object.keys(rows[0]).sort()).toEqual(['accounts', 'calendar_assignments', 'classes', 'course_names', 'enrollments', 'profile_pictures', 'profiles', 'reports', 'sync_runs'])
  })

  it('refuses the preview to everyone but super administrators, and fails cleanly when R2 does', async () => {
    const owner = superAdmin()
    const admin = harness.user('admin@example.com', { admin: true })
    expect((await post('site-reset-preview', { body: {} }))?.status).toBe(401)
    const forbidden = await post('site-reset-preview', { token: admin.token, body: {} })
    expect(forbidden?.status).toBe(403)
    expect(await forbidden?.json()).toEqual({ error: 'protected_access_required', message: 'This account cannot reset the website.' })
    expect(harness.bucket.operations).toEqual([])

    harness.bucket.failing.add('list')
    const failed = await post('site-reset-preview', { token: owner.token, body: {} })
    expect(failed?.status).toBe(500)
    expect(await failed?.json()).toMatchObject({ error: 'site_reset_preview_failed' })
  })

  it('removes every profile picture and share preview, then resets the database, keeping the caller', async () => {
    const owner = superAdmin()
    const student = harness.user('student@example.com')
    populateStorage([owner.userId, student.userId])

    const response = await post('site-reset', { token: owner.token, body: { confirmation: SITE_RESET_CONFIRMATION } })
    expect(response?.status).toBe(200)
    const body = await response?.json() as Record<string, unknown>
    expect(body).toMatchObject({ reset: true, removed_profile_pictures: 2, deleted: expect.objectContaining({ accounts: 1 }) })
    expect([...harness.bucket.objects.keys()]).toEqual(['notes/keep.txt'])
    expect(accounts()).toBe(1)
    expect(harness.db.value<string>('SELECT id FROM auth_users')).toBe(owner.userId)
    const deletes = harness.bucket.operations.filter((operation) => operation.startsWith('delete'))
    expect(deletes).toHaveLength(1)
  })

  it('refuses wrong confirmations, non-super-administrators, signed-out and reset-link sessions without deleting anything', async () => {
    superAdmin()
    const admin = harness.user('admin@example.com', { admin: true })
    const link = harness.backend.requestPasswordRecovery({ email: 'owner@example.com', ip: '203.0.113.7' })
    const recovery = harness.backend.redeemRecoveryToken(link.token)
    populateStorage([admin.userId])
    const before = accounts()

    const wrong = await post('site-reset', { token: admin.token, body: { confirmation: 'RESET' } })
    expect(wrong?.status).toBe(400)
    expect(await wrong?.json()).toMatchObject({ error: 'confirmation_required' })
    const forbidden = await post('site-reset', { token: admin.token, body: { confirmation: SITE_RESET_CONFIRMATION } })
    expect(forbidden?.status).toBe(403)
    for (const token of [undefined, 'ss_not-a-session', recovery?.token]) {
      const refused = await post('site-reset', { token, body: { confirmation: SITE_RESET_CONFIRMATION } })
      expect(refused?.status).toBe(401)
      expect(await refused?.json()).toEqual({ error: 'authentication_required', message: 'Sign in again before using protected tools.' })
    }
    expect(harness.bucket.operations).toEqual([])
    expect(harness.bucket.objects.size).toBe(4)
    expect(accounts()).toBe(before)
  })

  it('retires the retained administrator’s current picture and cancels a pending upload during reset', async () => {
    const owner = superAdmin()
    const published = harness.backend.startAvatarUpload(owner.token)
    const pending = harness.backend.startAvatarUpload(owner.token)
    if (published.status !== 200 || pending.status !== 200) throw new Error('Expected authorized uploads')
    harness.bucket.seed(published.key)
    harness.backend.publishAvatar(owner.token, owner.userId, published.key)
    expect((await post('site-reset', { token: owner.token, body: { confirmation: SITE_RESET_CONFIRMATION } }))?.status).toBe(200)
    await retryPictureDeletes(harness.env)
    expect(await putNewPicture(harness.env.AVATARS, pending.key, new Uint8Array([42]).buffer, {})).toBeNull()
    expect(harness.backend.publishAvatar(owner.token, owner.userId, pending.key).accepted).toBe(false)
    expect(harness.backend.avatarLocation(owner.userId)).toBeNull()
    await retryPictureDeletes(harness.env)
    expect(harness.bucket.objects.get(pending.key)?.bytes.byteLength).toBe(0)
    expect(harness.bucket.objects.has(published.key)).toBe(false)
  })

  it('leaves the database untouched when listing or deleting in R2 fails', async () => {
    const owner = superAdmin()
    harness.user('student@example.com')
    populateStorage([owner.userId])
    for (const failing of ['list', 'delete'] as const) {
      harness.bucket.failing.clear()
      harness.bucket.failing.add(failing)
      const response = await post('site-reset', { token: owner.token, body: { confirmation: SITE_RESET_CONFIRMATION } })
      expect(response?.status).toBe(500)
      expect(await response?.json()).toMatchObject({ error: 'site_reset_failed' })
      expect(accounts()).toBe(2)
    }
  })

  it('stops instead of listing without bound', async () => {
    const owner = superAdmin()
    for (let index = 0; index <= MAX_STORAGE_LIST_PAGES * 1000; index += 1) harness.bucket.seed(`share-previews/${String(index).padStart(6, '0')}.png`)
    const response = await post('site-reset', { token: owner.token, body: { confirmation: SITE_RESET_CONFIRMATION } })
    expect(response?.status).toBe(500)
    expect(harness.bucket.operations.filter((operation) => operation.startsWith('list'))).toHaveLength(MAX_STORAGE_LIST_PAGES)
    expect(harness.bucket.operations.some((operation) => operation.startsWith('delete'))).toBe(false)
    expect(accounts()).toBe(1)
  })
})

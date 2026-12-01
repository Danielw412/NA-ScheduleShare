import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { handleDeleteAccount, type DeleteAccountDependencies, type DeleteAccountRequest } from '../../src/functions/deleteAccount/core'
import { handleFunctions } from '../../src/routes/functions'
import { createWorkerHarness, type WorkerHarness } from './support'

/**
 * `POST /functions/delete-account`: the original Edge Function's tests on the
 * core, then the route against the real database and a fake R2 bucket.
 */

const USER_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const ORIGIN = 'https://app.example'

function dependencies(): DeleteAccountDependencies {
  return {
    verifyUser: vi.fn(async () => ({ id: USER_ID })),
    revokeSessions: vi.fn(async () => undefined),
    deleteAvatar: vi.fn(async () => undefined),
    deleteUser: vi.fn(async () => undefined),
    recordEvent: vi.fn(async () => undefined),
  }
}

function coreRequest(body: unknown = { confirmation: 'DELETE' }, token: string | null = 'caller-token'): DeleteAccountRequest {
  return { token, body }
}

describe('delete-account core (ported from the Edge Function)', () => {
  it('derives the account from the session, revokes sessions, then removes the account', async () => {
    const deps = dependencies()
    const result = await handleDeleteAccount(coreRequest({ confirmation: 'DELETE', user_id: 'attacker-target' }), deps)
    expect(result).toEqual({ status: 200, body: { deleted: true, removed_profile_picture: true } })
    expect(deps.verifyUser).toHaveBeenCalledWith('caller-token')
    expect(deps.revokeSessions).toHaveBeenCalledWith(USER_ID)
    expect(deps.deleteAvatar).toHaveBeenCalledWith(USER_ID)
    expect(deps.deleteUser).toHaveBeenCalledWith(USER_ID)
    expect(vi.mocked(deps.revokeSessions).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(deps.deleteAvatar).mock.invocationCallOrder[0])
    expect(vi.mocked(deps.deleteAvatar).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(deps.deleteUser).mock.invocationCallOrder[0])
    expect(vi.mocked(deps.recordEvent).mock.calls).toEqual([[USER_ID, 'account_deletion_requested', 'requested'], [USER_ID, 'account_deleted', 'succeeded']])
  })

  it('requires an exact explicit confirmation', async () => {
    const deps = dependencies()
    expect(await handleDeleteAccount(coreRequest({ confirmation: 'delete' }), deps))
      .toEqual({ status: 400, body: { error: 'confirmation_required', message: 'Type DELETE to confirm permanent account deletion.' } })
    expect(await handleDeleteAccount({ token: 'caller-token', body: undefined, invalidJson: true }, deps))
      .toEqual({ status: 400, body: { error: 'invalid_request', message: 'Type DELETE to confirm permanent account deletion.' } })
    expect(deps.verifyUser).not.toHaveBeenCalled()
    expect(deps.revokeSessions).not.toHaveBeenCalled()
    expect(deps.deleteUser).not.toHaveBeenCalled()
  })

  it('requires authentication', async () => {
    expect((await handleDeleteAccount(coreRequest({ confirmation: 'DELETE' }, null), dependencies())).status).toBe(401)
    const deps = dependencies()
    vi.mocked(deps.verifyUser).mockResolvedValue(null)
    expect(await handleDeleteAccount(coreRequest(), deps)).toEqual({ status: 401, body: { error: 'authentication_required', message: 'Sign in again before deleting your account.' } })
    expect(deps.recordEvent).not.toHaveBeenCalled()
  })

  it('does not delete the account when profile-picture cleanup fails', async () => {
    const deps = dependencies()
    deps.onFailure = vi.fn()
    vi.mocked(deps.deleteAvatar).mockRejectedValue(new Error('storage unavailable'))
    const result = await handleDeleteAccount(coreRequest(), deps)
    expect(result).toEqual({ status: 500, body: { error: 'account_deletion_failed', message: 'Your account could not be deleted. Please try again.' } })
    expect(deps.deleteUser).not.toHaveBeenCalled()
    expect(deps.recordEvent).toHaveBeenLastCalledWith(USER_ID, 'account_deletion_failed', 'failed')
    expect(deps.onFailure).toHaveBeenCalledWith('delete_avatar', expect.any(Error))
  })

  it('does not begin destructive cleanup when global session revocation fails', async () => {
    const deps = dependencies()
    vi.mocked(deps.revokeSessions).mockRejectedValue(new Error('auth unavailable'))
    expect((await handleDeleteAccount(coreRequest(), deps)).status).toBe(500)
    expect(deps.deleteAvatar).not.toHaveBeenCalled()
    expect(deps.deleteUser).not.toHaveBeenCalled()
  })

  it('still succeeds when recording an event fails', async () => {
    const deps = dependencies()
    vi.mocked(deps.recordEvent).mockRejectedValue(new Error('log unavailable'))
    expect((await handleDeleteAccount(coreRequest(), deps)).status).toBe(200)
  })
})

describe('POST /functions/delete-account', () => {
  let harness: WorkerHarness
  const context = { waitUntil: () => undefined, passThroughOnException: () => undefined, props: {} } as unknown as ExecutionContext

  beforeEach(() => {
    harness = createWorkerHarness()
    vi.spyOn(console, 'log').mockImplementation(() => undefined)
  })
  afterEach(() => vi.restoreAllMocks())

  function post(init: { token?: string; body?: unknown; raw?: string } = {}) {
    const headers: Record<string, string> = { Origin: ORIGIN, 'Content-Type': 'application/json' }
    if (init.token) headers.Authorization = `Bearer ${init.token}`
    const request = new Request('https://api.example/functions/delete-account', {
      method: 'POST', headers, body: init.raw ?? (init.body === undefined ? undefined : JSON.stringify(init.body)),
    })
    return handleFunctions(request, harness.env, new URL(request.url), context)
  }

  function accountRows(userId: string) {
    return harness.db.get<{ users: number; profiles: number; sessions: number; tokens: number }>(
      `SELECT (SELECT count(*) FROM auth_users WHERE id = ?1) AS users, (SELECT count(*) FROM profiles WHERE id = ?1) AS profiles,
              (SELECT count(*) FROM auth_sessions WHERE user_id = ?1) AS sessions, (SELECT count(*) FROM auth_tokens WHERE user_id = ?1) AS tokens`,
      userId,
    )
  }

  function accountEvents(userId: string) {
    return harness.db.all<{ event_type: string; result: string | null }>(
      `SELECT event_type, result FROM event_logs WHERE subject_user_id = ? AND event_type IN ('account_deletion_requested', 'account_deleted', 'account_deletion_failed') ORDER BY created_at, rowid`, userId,
    )
  }

  it('deletes the caller, every one of their sessions and their picture, and nobody else', async () => {
    const ada = harness.user('ada@example.com')
    const other = harness.user('other@example.com')
    // A pending reset link must go too.
    expect(harness.backend.requestPasswordRecovery({ email: 'ada@example.com', ip: '203.0.113.7' }).token).toBeTruthy()
    harness.bucket.seed(`${ada.userId}/avatar`)
    harness.bucket.seed(`${other.userId}/avatar`)

    const response = await post({ token: ada.token, body: { confirmation: 'DELETE', user_id: other.userId } })
    expect(response?.status).toBe(200)
    expect(await response?.json()).toEqual({ deleted: true, removed_profile_picture: true })
    expect(response?.headers.get('Access-Control-Allow-Origin')).toBe(ORIGIN)
    expect(response?.headers.get('Cache-Control')).toBe('no-store')

    expect(accountRows(ada.userId)).toEqual({ users: 0, profiles: 0, sessions: 0, tokens: 0 })
    expect(accountRows(other.userId)).toMatchObject({ users: 1, profiles: 1, sessions: 1 })
    expect([...harness.bucket.objects.keys()]).toEqual([`${other.userId}/avatar`])
    expect(accountEvents(ada.userId)).toEqual([
      { event_type: 'account_deletion_requested', result: 'requested' },
      { event_type: 'account_deleted', result: 'succeeded' },
    ])
    // The ended session is refused afterwards.
    expect((await post({ token: ada.token, body: { confirmation: 'DELETE' } }))?.status).toBe(401)
  })

  it('refuses signed-out callers, ended sessions and password-reset-only sessions without changing anything', async () => {
    const ada = harness.user('ada@example.com')
    const link = harness.backend.requestPasswordRecovery({ email: 'ada@example.com', ip: '203.0.113.7' })
    const recovery = harness.backend.redeemRecoveryToken(link.token)
    expect(recovery?.recovery).toBe(true)

    for (const token of [undefined, 'ss_not-a-session', recovery?.token]) {
      const response = await post({ token, body: { confirmation: 'DELETE' } })
      expect(response?.status).toBe(401)
      expect(await response?.json()).toEqual({ error: 'authentication_required', message: 'Sign in again before deleting your account.' })
    }
    expect(accountRows(ada.userId)).toMatchObject({ users: 1, profiles: 1 })
    expect(harness.bucket.operations).toEqual([])
    expect(accountEvents(ada.userId)).toEqual([])
  })

  it('requires the exact confirmation, including for malformed bodies', async () => {
    const ada = harness.user('ada@example.com')
    const wrong = await post({ token: ada.token, body: { confirmation: 'delete' } })
    expect(wrong?.status).toBe(400)
    expect(await wrong?.json()).toMatchObject({ error: 'confirmation_required' })
    const malformed = await post({ token: ada.token, raw: '{not json' })
    expect(malformed?.status).toBe(400)
    expect(await malformed?.json()).toMatchObject({ error: 'invalid_request' })
    expect(accountRows(ada.userId)).toMatchObject({ users: 1 })
  })

  it('keeps the account when removing the picture from R2 fails, after signing every session out as before', async () => {
    const warnings = vi.spyOn(console, 'log').mockImplementation(() => undefined)
    const ada = harness.user('ada@example.com')
    harness.bucket.failing.add('delete')
    const response = await post({ token: ada.token, body: { confirmation: 'DELETE' } })
    expect(response?.status).toBe(500)
    expect(await response?.json()).toEqual({ error: 'account_deletion_failed', message: 'Your account could not be deleted. Please try again.' })
    expect(accountRows(ada.userId)).toMatchObject({ users: 1, profiles: 1, sessions: 0 })
    expect(accountEvents(ada.userId)).toEqual([
      { event_type: 'account_deletion_requested', result: 'requested' },
      { event_type: 'account_deletion_failed', result: 'failed' },
    ])
    const lines = warnings.mock.calls.map(([line]) => String(line))
    expect(lines.map((line) => JSON.parse(line) as Record<string, unknown>)).toEqual(expect.arrayContaining([
      expect.objectContaining({ event: 'account_deletion_step_failed', step: 'delete_avatar', error_name: 'Error' }),
    ]))
    for (const line of lines) expect(line).not.toContain(ada.userId)
  })
})

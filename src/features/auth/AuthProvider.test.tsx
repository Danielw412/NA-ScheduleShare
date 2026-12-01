import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ApiSession, AuthEvent } from '../../lib/api/client'
import { AuthProvider, useAuth } from './AuthProvider'

type AuthListener = (event: AuthEvent, session: ApiSession | null) => void

const mocks = vi.hoisted(() => ({
  listener: undefined as AuthListener | undefined,
  session: null as ApiSession | null,
  getUser: vi.fn(),
  isPasswordRecovery: vi.fn(),
  takeRedirectError: vi.fn(),
  markUserActive: vi.fn(async () => undefined),
  rpc: vi.fn(),
  unsubscribe: vi.fn(),
}))

vi.mock('../../lib/api/client', () => {
  const client = {
    auth: {
      getUser: mocks.getUser,
      getSession: () => mocks.session,
      isPasswordRecovery: mocks.isPasswordRecovery,
      takeRedirectError: mocks.takeRedirectError,
      onAuthStateChange: (listener: AuthListener) => {
        mocks.listener = listener
        return mocks.unsubscribe
      },
    },
    rpc: mocks.rpc,
  }
  return { api: client, apiClient: client, demoModeEnabled: false, isApiConfigured: true }
})

vi.mock('../../lib/api/data', () => ({ markUserActive: mocks.markUserActive }))

function profileRow(id: string) {
  return {
    id,
    full_name: `Student ${id}`,
    grade: 11,
    privacy_setting: 'classmates',
    onboarding_completed: true,
    students_visited_at: null,
    created_at: '2026-07-30T00:00:00Z',
    updated_at: '2026-07-30T00:00:00Z',
  }
}

function sessionFor(id: string, recovery = false): ApiSession {
  return { access_token: `ss_${id}`, expires_at: '2026-12-31T00:00:00.000Z', recovery, user: { id, email: `${id}@example.com` } }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((promiseResolve) => {
    resolve = promiseResolve
  })
  return { promise, resolve }
}

function AuthState() {
  const { loading, passwordRecovery, profile, user } = useAuth()
  return (
    <>
      <output data-testid="loading">{loading ? 'loading' : 'ready'}</output>
      <output data-testid="user">{user?.id ?? 'none'}</output>
      <output data-testid="profile">{profile?.id ?? 'none'}</output>
      <output data-testid="recovery">{passwordRecovery ? 'recovery' : 'normal'}</output>
    </>
  )
}

function renderProvider() {
  return render(<AuthProvider><AuthState /></AuthProvider>)
}

/** The server's answers for a signed-in, active student. */
function answerRpcFor(profile: (name: string) => Promise<{ data: unknown; error: unknown }> | { data: unknown; error: unknown }) {
  mocks.rpc.mockImplementation((name: string) => {
    if (name === 'get_my_account_state') return Promise.resolve({ data: [{ suspended: false, suspension_reason: null, deleted: false }], error: null })
    if (name === 'get_my_profile') return Promise.resolve(profile(name))
    return Promise.resolve({ data: false, error: null })
  })
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.listener = undefined
  mocks.session = null
  mocks.isPasswordRecovery.mockResolvedValue(false)
  mocks.takeRedirectError.mockReturnValue(null)
  answerRpcFor(() => ({ data: profileRow(mocks.session?.user.id ?? 'user-a'), error: null }))
})

afterEach(() => cleanup())

describe('AuthProvider hydration', () => {
  it('treats a missing session as a normal signed-out state', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    mocks.getUser.mockResolvedValue({ data: null, error: null })

    renderProvider()

    await waitFor(() => expect(screen.getByTestId('loading')).toHaveTextContent('ready'))
    expect(screen.getByTestId('user')).toHaveTextContent('none')
    expect(mocks.rpc).not.toHaveBeenCalled()
    expect(consoleError).not.toHaveBeenCalled()
    consoleError.mockRestore()
  })

  it('finishes loading when the session cannot be verified', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    mocks.getUser.mockResolvedValue({ data: null, error: new Error('network_error') })

    renderProvider()

    await waitFor(() => expect(screen.getByTestId('loading')).toHaveTextContent('ready'))
    expect(screen.getByTestId('user')).toHaveTextContent('none')
    expect(mocks.rpc).not.toHaveBeenCalled()
    consoleError.mockRestore()
  })

  it('finishes loading when the profile request fails', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    mocks.session = sessionFor('user-a')
    mocks.getUser.mockResolvedValue({ data: mocks.session.user, error: null })
    answerRpcFor(() => ({ data: null, error: new Error('profile unavailable') }))

    renderProvider()

    await waitFor(() => expect(screen.getByTestId('loading')).toHaveTextContent('ready'))
    expect(screen.getByTestId('user')).toHaveTextContent('user-a')
    expect(screen.getByTestId('profile')).toHaveTextContent('none')
    consoleError.mockRestore()
  })

  it('does not restore private profile state after sign-out during hydration', async () => {
    const profileRequest = deferred<{ data: ReturnType<typeof profileRow>; error: null }>()
    mocks.session = sessionFor('user-a')
    mocks.getUser.mockResolvedValue({ data: mocks.session.user, error: null })
    answerRpcFor(() => profileRequest.promise)

    renderProvider()
    await waitFor(() => expect(mocks.rpc).toHaveBeenCalledWith('get_my_profile'))

    mocks.session = null
    act(() => mocks.listener?.('SIGNED_OUT', null))
    expect(screen.getByTestId('loading')).toHaveTextContent('ready')
    expect(screen.getByTestId('user')).toHaveTextContent('none')
    expect(screen.getByTestId('profile')).toHaveTextContent('none')

    await act(async () => {
      profileRequest.resolve({ data: profileRow('user-a'), error: null })
      await profileRequest.promise
    })

    expect(screen.getByTestId('user')).toHaveTextContent('none')
    expect(screen.getByTestId('profile')).toHaveTextContent('none')
  })

  it('lets a newer auth event supersede a delayed initial-session lookup', async () => {
    const initialUser = deferred<{ data: { id: string; email: string }; error: null }>()
    mocks.getUser.mockReturnValue(initialUser.promise)
    renderProvider()
    await waitFor(() => expect(mocks.listener).toBeTypeOf('function'))

    mocks.session = sessionFor('user-b')
    act(() => mocks.listener?.('SIGNED_IN', mocks.session))
    await waitFor(() => expect(screen.getByTestId('profile')).toHaveTextContent('user-b'))

    await act(async () => {
      initialUser.resolve({ data: { id: 'user-a', email: 'user-a@example.com' }, error: null })
      await initialUser.promise
    })

    expect(screen.getByTestId('user')).toHaveTextContent('user-b')
    expect(screen.getByTestId('profile')).toHaveTextContent('user-b')
  })
})

describe('AuthProvider and password-reset sessions', () => {
  it('shows only the reset screen for a reset-link session and asks the server for nothing else', async () => {
    mocks.session = sessionFor('user-a', true)
    mocks.getUser.mockResolvedValue({ data: mocks.session.user, error: null })
    mocks.isPasswordRecovery.mockResolvedValue(true)

    renderProvider()

    await waitFor(() => expect(screen.getByTestId('recovery')).toHaveTextContent('recovery'))
    expect(screen.getByTestId('loading')).toHaveTextContent('ready')
    expect(screen.getByTestId('user')).toHaveTextContent('user-a')
    // The server refuses every function to a reset-link session, so none is called.
    expect(mocks.rpc).not.toHaveBeenCalled()
    expect(mocks.markUserActive).not.toHaveBeenCalled()
  })

  it('follows another tab: a reset link opened there starts recovery here, and a full sign-in ends it', async () => {
    mocks.getUser.mockResolvedValue({ data: null, error: null })
    renderProvider()
    await waitFor(() => expect(screen.getByTestId('loading')).toHaveTextContent('ready'))

    mocks.session = sessionFor('user-a', true)
    act(() => mocks.listener?.('PASSWORD_RECOVERY', mocks.session))
    expect(screen.getByTestId('recovery')).toHaveTextContent('recovery')
    expect(mocks.rpc).not.toHaveBeenCalled()

    mocks.session = sessionFor('user-a')
    act(() => mocks.listener?.('SIGNED_IN', mocks.session))
    await waitFor(() => expect(screen.getByTestId('profile')).toHaveTextContent('user-a'))
    expect(screen.getByTestId('recovery')).toHaveTextContent('normal')
  })
})

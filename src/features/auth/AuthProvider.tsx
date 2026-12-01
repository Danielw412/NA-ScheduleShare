import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { demoProfile } from '../../lib/demo-data'
import { setUser as setObservabilityUser } from '../../lib/observability'
import type { AccountState, Grade, PrivacySetting, Profile } from '../../lib/domain'
import { authRedirectUrl } from '../../lib/authRedirect'
import { apiClient, demoModeEnabled, isApiConfigured, type ApiUser } from '../../lib/api/client'
import { markUserActive } from '../../lib/api/data'
import { authErrorCodeMessage, authErrorMessage } from './authErrors'
import { useToast } from '../../components/ui/Toast'

interface CurrentUser {
  id: string
  email: string | null
}

interface OnboardingInput {
  fullName: string
  grade: Grade
  privacySetting: PrivacySetting
}

interface ProfileUpdateInput {
  fullName: string
  privacySetting: PrivacySetting
}

interface AuthContextValue {
  user: CurrentUser | null
  profile: Profile | null
  accountState: AccountState | null
  loading: boolean
  passwordRecovery: boolean
  avatarRevision: number | undefined
  isAdmin: boolean
  isDemo: boolean
  configurationMissing: boolean
  /** Why the last Google sign-in or password-reset link failed, ready to show; null otherwise. */
  authRedirectError: string | null
  dismissAuthRedirectError: () => void
  signInWithGoogle: () => Promise<void>
  signInWithPassword: (email: string, password: string) => Promise<void>
  signUpWithPassword: (email: string, password: string) => Promise<void>
  requestPasswordReset: (email: string) => Promise<void>
  updateRecoveredPassword: (password: string) => Promise<void>
  signOut: () => Promise<void>
  completeOnboarding: (input: OnboardingInput) => Promise<void>
  updateProfile: (input: ProfileUpdateInput) => Promise<void>
  markStudentsVisited: () => Promise<void>
  refreshProfile: () => Promise<void>
  refreshAvatar: () => void
}

const AuthContext = createContext<AuthContextValue | null>(null)

const activeAccount: AccountState = { suspended: false, suspension_reason: null, deleted: false }

function onboardingErrorMessage(code: string | undefined): string {
  if (code === '42501') {
    return 'Your profile could not be saved because this account is not allowed to make that change. Please sign in again or contact an administrator.'
  }
  if (code === '23514' || code === '22001' || code === '22P02') {
    return 'Please check that your name, grade, and privacy setting are valid.'
  }
  return 'We could not save your profile right now. Please try again.'
}

function toProfile(row: Record<string, unknown>): Profile {
  return {
    id: row.id as string,
    full_name: row.full_name as string,
    grade: row.grade as Grade | null,
    privacy_setting: row.privacy_setting as PrivacySetting,
    onboarding_completed: row.onboarding_completed as boolean,
    students_visited_at: (row.students_visited_at as string | null) ?? null,
    created_at: row.created_at as string,
    updated_at: row.updated_at as string,
  }
}

function currentUserFrom(user: ApiUser | null | undefined): CurrentUser | null {
  return user ? { id: user.id, email: user.email ?? null } : null
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const { showToast } = useToast()
  const [user, setUser] = useState<CurrentUser | null>(null)
  const [profile, setProfile] = useState<Profile | null>(null)
  const [accountState, setAccountState] = useState<AccountState | null>(null)
  const [isAdmin, setIsAdmin] = useState(false)
  const [loading, setLoading] = useState(true)
  const [passwordRecovery, setPasswordRecovery] = useState(false)
  const [authRedirectError, setAuthRedirectError] = useState<string | null>(null)
  const [avatarRevision, setAvatarRevision] = useState<number>()
  const hydrationGeneration = useRef(0)
  const isDemo = !isApiConfigured && demoModeEnabled

  const hydrateUser = useCallback(async (nextUser: CurrentUser | null) => {
    const generation = ++hydrationGeneration.current
    const isCurrent = () => hydrationGeneration.current === generation
    setUser(nextUser)
    setProfile(null)
    setAvatarRevision(undefined)
    setIsAdmin(false)
    setAccountState(null)
    // A password-reset session may only choose a new password; the app shows nothing else until then.
    if (!nextUser || !apiClient || apiClient.auth.getSession()?.recovery) {
      setLoading(false)
      return
    }

    setLoading(true)
    try {
      const { data: accountData, error: accountError } = await apiClient.rpc('get_my_account_state')
      if (!isCurrent()) return
      if (accountError) throw accountError
      const accountRow = Array.isArray(accountData) ? accountData[0] : accountData
      const nextAccount: AccountState = accountRow
        ? {
            suspended: Boolean((accountRow as Record<string, unknown>).suspended),
            suspension_reason: ((accountRow as Record<string, unknown>).suspension_reason as string | null) ?? null,
            deleted: Boolean((accountRow as Record<string, unknown>).deleted),
          }
        : activeAccount
      setAccountState(nextAccount)
      if (nextAccount.suspended || nextAccount.deleted) return

      const [profileResult, adminResult] = await Promise.all([
        apiClient.rpc<Record<string, unknown> | null>('get_my_profile'),
        apiClient.rpc('is_current_user_admin'),
      ])
      if (!isCurrent()) return
      if (profileResult.error) throw profileResult.error
      setProfile(profileResult.data ? toProfile(profileResult.data) : null)
      setIsAdmin(Boolean(adminResult.data))
    } finally {
      if (isCurrent()) setLoading(false)
    }
  }, [])

  useEffect(() => {
    if (isDemo) {
      // Local demo only: `?demo=guest` previews the signed-out experience.
      if (new URLSearchParams(window.location.search).get('demo') === 'guest') {
        setLoading(false)
        return
      }
      setUser({ id: demoProfile.id, email: 'jordan@example.com' })
      setProfile(demoProfile)
      setAccountState(activeAccount)
      setIsAdmin(true)
      setLoading(false)
      return
    }
    if (!apiClient) {
      setLoading(false)
      return
    }

    const client = apiClient
    let active = true
    let authEventObserved = false
    const reportHydrationFailure = (error: unknown) => {
      if (import.meta.env.DEV) console.error('Could not load the authenticated user.', error)
    }
    void Promise.all([client.auth.getUser(), client.auth.isPasswordRecovery()]).then(([{ data, error }, recovery]) => {
      if (!active) return
      // Both calls wait for a returning Google or password-reset redirect, so its outcome is known now.
      const redirectError = client.auth.takeRedirectError()
      if (redirectError) setAuthRedirectError(authErrorCodeMessage(redirectError))
      if (authEventObserved) return
      if (error) {
        setLoading(false)
        reportHydrationFailure(error)
        return
      }
      if (recovery) setPasswordRecovery(true)
      void hydrateUser(currentUserFrom(data)).catch(reportHydrationFailure)
    }, (error: unknown) => {
      if (!active || authEventObserved) return
      setLoading(false)
      reportHydrationFailure(error)
    })
    const unsubscribe = client.auth.onAuthStateChange((event, session) => {
      if (!active) return
      authEventObserved = true
      // Follows the session itself, so a full sign-in in another tab also ends the reset screen here.
      setPasswordRecovery(event === 'PASSWORD_RECOVERY' || session?.recovery === true)
      void hydrateUser(currentUserFrom(session?.user)).catch(reportHydrationFailure)
    })
    return () => {
      active = false
      hydrationGeneration.current += 1
      unsubscribe()
    }
  }, [hydrateUser, isDemo])

  useEffect(() => {
    if (!user || passwordRecovery || accountState?.suspended || accountState?.deleted || isDemo) return
    void markUserActive().catch(() => undefined)
    const timer = window.setInterval(() => void markUserActive().catch(() => undefined), 10 * 60 * 1000)
    return () => window.clearInterval(timer)
  }, [accountState?.deleted, accountState?.suspended, isDemo, passwordRecovery, user])

  const dismissAuthRedirectError = useCallback(() => setAuthRedirectError(null), [])

  const signInWithGoogle = useCallback(async () => {
    if (!apiClient) throw new Error('Sign-in isn’t set up on this copy of the site.')
    setAuthRedirectError(null)
    await apiClient.auth.signInWithGoogle(authRedirectUrl())
  }, [])

  const signInWithPassword = useCallback(async (email: string, password: string) => {
    if (!apiClient) throw new Error('Sign-in isn’t set up on this copy of the site.')
    const { error } = await apiClient.auth.signInWithPassword(email, password)
    if (error) throw new Error(authErrorMessage(error))
  }, [])

  const signUpWithPassword = useCallback(async (email: string, password: string) => {
    if (!apiClient) throw new Error('Sign-in isn’t set up on this copy of the site.')
    const { error } = await apiClient.auth.signUp(email, password)
    if (error) throw new Error(authErrorMessage(error))
  }, [])

  const requestPasswordReset = useCallback(async (email: string) => {
    if (!apiClient) throw new Error('Sign-in isn’t set up on this copy of the site.')
    const { error } = await apiClient.auth.requestPasswordReset(email, authRedirectUrl())
    if (error) throw new Error(authErrorMessage(error))
  }, [])

  const updateRecoveredPassword = useCallback(async (password: string) => {
    if (!apiClient) throw new Error('Sign-in isn’t set up on this copy of the site.')
    const { error } = await apiClient.auth.updatePassword(password)
    if (error) throw new Error(authErrorMessage(error))
    setPasswordRecovery(false)
  }, [])

  const signOut = useCallback(async () => {
    if (isDemo) return
    if (!apiClient) return
    const { error } = await apiClient.auth.signOut()
    if (error) showToast('Sign-out could not be confirmed. Check your connection and try again.', 'error')
  }, [isDemo, showToast])

  const completeOnboarding = useCallback(async (input: OnboardingInput) => {
    if (isDemo) {
      setProfile((current) => current ? { ...current, full_name: input.fullName, grade: input.grade, privacy_setting: input.privacySetting, onboarding_completed: true } : current)
      return
    }
    if (!apiClient || !user) throw new Error('You must be signed in.')
    const { error } = await apiClient.rpc('complete_onboarding', {
      p_full_name: input.fullName,
      p_grade: input.grade,
      p_privacy_setting: input.privacySetting,
    })
    if (error) {
      if (import.meta.env.DEV) console.error('Could not complete onboarding.', error)
      throw new Error(onboardingErrorMessage(error.code))
    }
    await hydrateUser(user)
  }, [hydrateUser, isDemo, user])

  const updateProfile = useCallback(async (input: ProfileUpdateInput) => {
    const fullName = input.fullName.trim().replace(/\s+/g, ' ')
    if (fullName.length < 2 || fullName.length > 100) throw new Error('Full name must be between 2 and 100 characters.')
    if (isDemo) {
      setProfile((current) => current ? { ...current, full_name: fullName, privacy_setting: input.privacySetting } : current)
      return
    }
    if (!apiClient || !user) throw new Error('You must be signed in.')
    const { error } = await apiClient.rpc('update_my_profile', { p_full_name: fullName, p_privacy_setting: input.privacySetting })
    if (error) throw new Error(onboardingErrorMessage(error.code))
    await hydrateUser(user)
  }, [hydrateUser, isDemo, user])

  const refreshProfile = useCallback(async () => {
    await hydrateUser(user)
  }, [hydrateUser, user])

  const refreshAvatar = useCallback(() => setAvatarRevision(Date.now()), [])

  const markStudentsVisited = useCallback(async () => {
    if (profile?.students_visited_at) return
    const visitedAt = new Date().toISOString()
    if (isDemo) {
      setProfile((current) => current ? { ...current, students_visited_at: visitedAt } : current)
      return
    }
    if (!apiClient || !user) throw new Error('You must be signed in.')
    const { data, error } = await apiClient.rpc('mark_students_visited')
    if (error) throw error
    // The server records the time; use it when returned, otherwise this approximation is only for display state.
    const recordedAt = typeof data === 'string' ? data : visitedAt
    setProfile((current) => current ? { ...current, students_visited_at: current.students_visited_at ?? recordedAt } : current)
  }, [isDemo, profile?.students_visited_at, user])

  // Error reports carry only the opaque account id — never a name or email.
  useEffect(() => {
    setObservabilityUser(user ? { id: user.id } : null)
  }, [user?.id])

  const value = useMemo<AuthContextValue>(() => ({
    user,
    profile,
    accountState,
    loading,
    passwordRecovery,
    avatarRevision,
    isAdmin,
    isDemo,
    configurationMissing: !isApiConfigured && !isDemo,
    authRedirectError,
    dismissAuthRedirectError,
    signInWithGoogle,
    signInWithPassword,
    signUpWithPassword,
    requestPasswordReset,
    updateRecoveredPassword,
    signOut,
    completeOnboarding,
    updateProfile,
    markStudentsVisited,
    refreshProfile,
    refreshAvatar,
  }), [accountState, authRedirectError, avatarRevision, completeOnboarding, dismissAuthRedirectError, isAdmin, isDemo, loading, markStudentsVisited, passwordRecovery, profile, refreshAvatar, refreshProfile, requestPasswordReset, signInWithGoogle, signInWithPassword, signOut, signUpWithPassword, updateProfile, updateRecoveredPassword, user])

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>
}

export function useAuth(): AuthContextValue {
  const context = useContext(AuthContext)
  if (!context) throw new Error('useAuth must be used within AuthProvider')
  return context
}

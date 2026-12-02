import { ApiError } from '../../lib/api/client'

/**
 * Student-facing messages for authentication failures, keyed by the API's
 * stable error codes. Password and Google sign-in failures arrive as
 * `ApiError` values; Google failures arrive as a bare code after the redirect
 * back to the site (`api.auth.takeRedirectError()`).
 */
const messages: Record<string, string> = {
  invalid_credentials: 'That email and password don’t match an account. Check them and try again.',
  user_already_exists: 'An account already uses that email. Sign in instead, or reset your password.',
  validation_failed: 'Check that your email address and password are valid, then try again.',
  over_request_rate_limit: 'Too many attempts. Wait a few minutes, then try again.',
  otp_expired: 'That password reset link has expired or was already used. Request a new one.',
  recovery_session_required: 'Your password reset session has ended. Request a new reset link.',
  session_invalid: 'Your session has ended. Sign in again.',
  access_denied: 'Google sign-in was cancelled. Try again when you’re ready.',
  account_exists: 'An account with that email already exists. Sign in with its email and password instead, or ask an administrator for help.',
  unsupported_email: 'That email address can’t be used here. Use an address with only English letters, digits, and common symbols.',
  recovery_session: 'Choose a new password to finish signing in.',
  google_email_unverified: 'Google hasn’t verified that email address. Verify it with Google, or sign in with your email and password.',
  provider_unavailable: 'Google sign-in isn’t available right now. Try again later, or use your email and password.',
  provider_error: 'Google sign-in didn’t finish. Please try again.',
  invalid_state: 'That Google sign-in expired before it finished. Please try again.',
  invalid_grant: 'That Google sign-in expired before it finished. Please try again.',
}

const fallback = 'Sign-in didn’t work. Please try again.'

/** The message for an authentication error code (Google redirect failures and API errors). */
export function authErrorCodeMessage(code: string): string {
  return messages[code] ?? fallback
}

/** The message for a failed authentication request. */
export function authErrorMessage(error: unknown): string {
  if (!(error instanceof ApiError)) return error instanceof Error && error.message ? error.message : fallback
  // These messages come from the server and are written for students.
  if (error.code === 'weak_password' || error.code === 'network_error') return error.message
  return authErrorCodeMessage(error.code)
}

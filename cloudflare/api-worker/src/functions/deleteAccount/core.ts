/**
 * `POST /functions/delete-account` (formerly the `delete-account` Edge
 * Function, supabase/functions/delete-account/core.ts): the signed-in user
 * permanently deletes their own account after typing DELETE.
 *
 * The account is always the caller's session's account; ids in the body are
 * ignored. Order and failure handling are the original's: record the request,
 * end every session, remove the profile picture, then delete the account. A
 * failure stops before the next step (so a storage failure never deletes the
 * account), records `account_deletion_failed`, and answers 500.
 */

export type AccountEvent = 'account_deletion_requested' | 'account_deleted' | 'account_deletion_failed'

export interface DeleteAccountDependencies {
  /** The caller's account, or null for a missing, ended or password-reset-only session. */
  verifyUser: (token: string) => Promise<{ id: string } | null>
  revokeSessions: (userId: string) => Promise<void>
  deleteAvatar: (userId: string) => Promise<void>
  deleteUser: (userId: string) => Promise<void>
  recordEvent: (userId: string, event: AccountEvent, result: string) => Promise<void>
  /** Told which step failed unexpectedly, for the function log. */
  onFailure?: (step: DeletionStep, error: unknown) => void
}

export type DeletionStep = 'verify_user' | 'revoke_sessions' | 'delete_avatar' | 'delete_user'

export interface FunctionResult {
  status: number
  body: Record<string, unknown>
}

export interface DeleteAccountRequest {
  token: string | null
  /** The parsed JSON body; `undefined` for an empty body, `invalidJson` when it did not parse. */
  body: unknown
  invalidJson?: boolean
}

class HttpError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message)
  }
}

const CONFIRMATION_MESSAGE = 'Type DELETE to confirm permanent account deletion.'

function confirmation(request: DeleteAccountRequest): string {
  // The original read the body with `request.json()`, which also rejects an empty body.
  if (request.invalidJson || request.body === undefined) throw new HttpError(400, 'invalid_request', CONFIRMATION_MESSAGE)
  const body = request.body
  if (!body || typeof body !== 'object' || Array.isArray(body)) return ''
  return String((body as Record<string, unknown>).confirmation ?? '')
}

export async function handleDeleteAccount(request: DeleteAccountRequest, dependencies: DeleteAccountDependencies): Promise<FunctionResult> {
  let userId: string | null = null
  let step: DeletionStep = 'verify_user'
  try {
    if (!request.token) throw new HttpError(401, 'authentication_required', 'Sign in again before deleting your account.')
    if (confirmation(request) !== 'DELETE') throw new HttpError(400, 'confirmation_required', CONFIRMATION_MESSAGE)
    const user = await dependencies.verifyUser(request.token)
    if (!user) throw new HttpError(401, 'authentication_required', 'Sign in again before deleting your account.')
    userId = user.id
    await dependencies.recordEvent(user.id, 'account_deletion_requested', 'requested').catch(() => undefined)
    step = 'revoke_sessions'
    await dependencies.revokeSessions(user.id)
    step = 'delete_avatar'
    await dependencies.deleteAvatar(user.id)
    step = 'delete_user'
    await dependencies.deleteUser(user.id)
    await dependencies.recordEvent(user.id, 'account_deleted', 'succeeded').catch(() => undefined)
    return { status: 200, body: { deleted: true, removed_profile_picture: true } }
  } catch (caught) {
    if (userId) await dependencies.recordEvent(userId, 'account_deletion_failed', 'failed').catch(() => undefined)
    if (caught instanceof HttpError) return { status: caught.status, body: { error: caught.code, message: caught.message } }
    dependencies.onFailure?.(step, caught)
    return { status: 500, body: { error: 'account_deletion_failed', message: 'Your account could not be deleted. Please try again.' } }
  }
}

import type { FunctionResult } from '../deleteAccount/core'

/**
 * `POST /functions/site-reset` (formerly the `site-reset` Edge Function,
 * supabase/functions/site-reset/core.ts): a super administrator wipes the
 * website, keeping their own account and the course catalog.
 *
 * Order and failure handling are the original's: the exact confirmation
 * phrase, then the caller's access, then every stored file is deleted, and
 * only then the database is reset in one transaction. A storage failure
 * answers 500 before the database is touched.
 */

export const SITE_RESET_CONFIRMATION = 'RESET SCHEDULESHARE KEEP MY ADMIN ACCOUNT AND COURSE NAMES'

export interface StoredFiles {
  /** `<user id>/avatar` objects. */
  profilePictures: string[]
  /** `share-previews/` objects: every schedule is removed, so their pictures go too. */
  previews: string[]
}

export interface SiteResetDependencies {
  /** The caller, or null for a missing, ended or password-reset-only session. */
  verifyAccess: (token: string) => Promise<{ userId: string; superAdmin: boolean } | null>
  listStoredFiles: () => Promise<StoredFiles>
  deleteStoredFiles: (keys: string[]) => Promise<void>
  resetDatabase: (actorId: string, confirmation: string) => Promise<Record<string, unknown>>
  /** Told which step failed unexpectedly, for the function log. */
  onFailure?: (step: SiteResetStep, error: unknown) => void
}

export type SiteResetStep = 'verify_access' | 'list_files' | 'delete_files' | 'reset_database'

export interface SiteResetRequest {
  token: string | null
  /** The parsed JSON body; anything unreadable counts as no confirmation, as before. */
  body: unknown
}

class HttpError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message)
  }
}

function readConfirmation(body: unknown): string {
  if (!body || typeof body !== 'object') return ''
  return String((body as Record<string, unknown>).confirmation ?? '')
}

export async function handleSiteReset(request: SiteResetRequest, dependencies: SiteResetDependencies): Promise<FunctionResult> {
  let step: SiteResetStep = 'verify_access'
  try {
    if (!request.token) throw new HttpError(401, 'authentication_required', 'Sign in again before using protected tools.')
    const confirmation = readConfirmation(request.body)
    if (confirmation !== SITE_RESET_CONFIRMATION) {
      throw new HttpError(400, 'confirmation_required', `Type ${SITE_RESET_CONFIRMATION} exactly to continue.`)
    }
    const access = await dependencies.verifyAccess(request.token)
    if (!access) throw new HttpError(401, 'authentication_required', 'Sign in again before using protected tools.')
    if (!access.superAdmin) throw new HttpError(403, 'protected_access_required', 'This account cannot reset the website.')
    step = 'list_files'
    const files = await dependencies.listStoredFiles()
    const keys = [...files.profilePictures, ...files.previews]
    step = 'delete_files'
    if (keys.length > 0) await dependencies.deleteStoredFiles(keys)
    step = 'reset_database'
    const deleted = await dependencies.resetDatabase(access.userId, confirmation)
    return { status: 200, body: { reset: true, deleted, removed_profile_pictures: files.profilePictures.length } }
  } catch (caught) {
    if (caught instanceof HttpError) return { status: caught.status, body: { error: caught.code, message: caught.message } }
    dependencies.onFailure?.(step, caught)
    return { status: 500, body: { error: 'site_reset_failed', message: 'The website reset did not complete. Contact the site owner before trying again.' } }
  }
}

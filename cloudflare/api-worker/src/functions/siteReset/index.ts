import { backend, type AppEnv } from '../../env'
import type { FunctionLogger } from '../../observability'
import { PREVIEW_PREFIX } from '../../share/previews'
import { deleteRetiredPictures, PICTURE_OBJECT } from '../../routes/avatars'
import { storage, type GuardedBucket } from '../../storage/bucket'
import type { FunctionResult } from '../deleteAccount/core'
import { handleSiteReset, type SiteResetDependencies, type SiteResetRequest, type StoredFiles } from './core'

/**
 * Wires site-reset and its preview to the Worker: access through the session,
 * the files in the R2 bucket (`storage(env)`), and the database reset through the
 * server-only `service_reset_site_data`.
 */

export const SITE_RESET_FUNCTION = 'site-reset'
export const SITE_RESET_PREVIEW_FUNCTION = 'site-reset-preview'

/** Listing pages (1000 objects each) read per request; a bucket larger than this fails safely instead of running unbounded. */
export const MAX_STORAGE_LIST_PAGES = 50
const DELETE_BATCH = 1000

export type StorageBucket = Pick<GuardedBucket, 'list' | 'delete'>

export class StorageTooLargeError extends Error {
  constructor() {
    super(`More than ${MAX_STORAGE_LIST_PAGES * 1000} stored files; run the reset again to continue.`)
    this.name = 'StorageTooLargeError'
  }
}

/** Every profile picture and share preview in the bucket, from a bounded listing. Other objects are left alone. */
export async function listStoredFiles(bucket: StorageBucket): Promise<StoredFiles> {
  const files: StoredFiles = { profilePictures: [], previews: [] }
  let cursor: string | undefined
  for (let page = 0; page < MAX_STORAGE_LIST_PAGES; page += 1) {
    const listing = await bucket.list({ cursor, limit: 1000 })
    for (const object of listing.objects) {
      if (PICTURE_OBJECT.test(object.key) && object.size > 0) files.profilePictures.push(object.key)
      else if (object.key.startsWith(PREVIEW_PREFIX)) files.previews.push(object.key)
    }
    if (!listing.truncated) return files
    cursor = listing.cursor
  }
  throw new StorageTooLargeError()
}

async function deleteStoredFiles(env: AppEnv, keys: string[]): Promise<void> {
  for (let index = 0; index < keys.length; index += DELETE_BATCH) {
    await deleteRetiredPictures(env, keys.slice(index, index + DELETE_BATCH))
  }
}

function logStep(logger: Pick<FunctionLogger, 'warn'> | undefined, event: string, step: string, error: unknown): void {
  logger?.warn(event, { step, error_name: error instanceof Error ? error.name : 'UnknownError' })
}

export function siteResetDependencies(env: AppEnv, logger?: Pick<FunctionLogger, 'warn'>): SiteResetDependencies {
  return {
    verifyAccess: async (token) => {
      const access = await backend(env, 'access', token)
      return access ? { userId: access.userId, superAdmin: access.superAdmin } : null
    },
    listStoredFiles: () => listStoredFiles(storage(env)),
    deleteStoredFiles: (keys) => deleteStoredFiles(env, keys),
    resetDatabase: async (actorId, confirmation) => {
      const result = await backend(env, 'callInternal', 'service_reset_site_data', { p_actor_id: actorId, p_confirmation: confirmation })
      if (!result.ok) throw Object.assign(new Error(result.error.message), { name: 'SiteResetRejected', code: result.error.code })
      return result.value as Record<string, unknown>
    },
    onFailure: (step, error) => logStep(logger, 'site_reset_step_failed', step, error),
  }
}

export function siteResetRequest(env: AppEnv, request: SiteResetRequest, logger?: Pick<FunctionLogger, 'warn'>): Promise<FunctionResult> {
  return handleSiteReset(request, siteResetDependencies(env, logger))
}

/**
 * `POST /functions/site-reset-preview`: `super_admin_get_site_reset_preview`
 * with the real `profile_pictures` count. The database function answers 0
 * for it because pictures live in R2; this counts them with the same bounded
 * listing the reset uses. The body is the function's own result, a one-row
 * array, so the website reads it exactly as before.
 */
export async function siteResetPreviewRequest(env: AppEnv, token: string | null, logger?: Pick<FunctionLogger, 'warn'>): Promise<{ status: number; body: unknown }> {
  const signIn = { error: 'authentication_required', message: 'Sign in again before using protected tools.' }
  if (!token) return { status: 401, body: signIn }
  const access = await backend(env, 'access', token)
  if (!access) return { status: 401, body: signIn }
  if (!access.superAdmin) return { status: 403, body: { error: 'protected_access_required', message: 'This account cannot reset the website.' } }
  const preview = await backend(env, 'callAsUser', access.userId, 'super_admin_get_site_reset_preview', {})
  if (!preview.ok) return { status: preview.error.code === '42501' ? 403 : 400, body: { error: preview.error.code, message: preview.error.message } }
  const rows = Array.isArray(preview.value) ? preview.value as Record<string, unknown>[] : []
  let files: StoredFiles
  try {
    files = await listStoredFiles(storage(env))
  } catch (error) {
    logStep(logger, 'site_reset_preview_step_failed', 'list_files', error)
    return { status: 500, body: { error: 'site_reset_preview_failed', message: 'The reset preview could not count profile pictures. Try again.' } }
  }
  return { status: 200, body: rows.map((row) => ({ ...row, profile_pictures: files.profilePictures.length })) }
}

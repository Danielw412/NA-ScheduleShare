import { apiClient } from './api/client'

export const MAX_PROFILE_PICTURE_BYTES = 7 * 1024 * 1024
const PROFILE_PICTURE_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp'])

function requireClient() {
  if (!apiClient) throw new Error('The NA ScheduleShare API is not configured.')
  return apiClient
}

export function profilePictureUrl(userId: string, revision?: string | number): string | null {
  if (!apiClient || !userId) return null
  return apiClient.avatars.publicUrl(userId, revision)
}

export function validateProfilePicture(file: File): string | null {
  if (!PROFILE_PICTURE_TYPES.has(file.type)) return 'Use a PNG, JPEG, or WebP image.'
  if (file.size === 0) return 'The selected image is empty.'
  if (file.size > MAX_PROFILE_PICTURE_BYTES) return 'Profile pictures must be 7 MB or smaller.'
  return null
}

/** Uploads the signed-in student's own profile picture; the server checks the image again. */
export async function uploadProfilePicture(file: File): Promise<void> {
  const validationError = validateProfilePicture(file)
  if (validationError) throw new Error(validationError)
  const { error } = await requireClient().avatars.upload(file)
  if (error) throw new Error(error.message || 'The profile picture could not be uploaded.')
}

/** Removes the signed-in student's own profile picture. */
export async function removeProfilePicture(): Promise<void> {
  const { error } = await requireClient().avatars.remove()
  if (error) throw new Error(error.message || 'The profile picture could not be removed.')
}

export async function adminRemoveProfilePicture(userId: string): Promise<void> {
  const client = requireClient()
  const { error } = await client.avatars.removeFor(userId)
  if (error) throw new Error(error.message || 'The profile picture could not be removed.')
  const { error: auditError } = await client.rpc('admin_record_profile_picture_removed', {
    p_user_id: userId,
    p_reason: 'Removed from admin console',
  })
  if (auditError) throw auditError
}

export async function deleteOwnAccount(confirmation: string): Promise<void> {
  const client = requireClient()
  const { error } = await client.functions.invoke('delete-account', { body: { confirmation } })
  if (error) {
    const message = typeof error.body.message === 'string' ? error.body.message : ''
    throw new Error(message || 'Your account could not be fully deleted. Your session may have been signed out; sign in again to retry or contact an administrator.')
  }
  client.auth.clearLocalSession()
}

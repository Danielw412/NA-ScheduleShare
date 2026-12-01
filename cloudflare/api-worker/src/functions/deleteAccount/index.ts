import { deleteAccountPictures } from '../../routes/avatars'
import { backend, type AppEnv } from '../../env'
import type { FunctionLogger } from '../../observability'
import { handleDeleteAccount, type DeleteAccountDependencies, type DeleteAccountRequest, type FunctionResult } from './core'

/**
 * Wires delete-account to the Worker: the session through `access` (null for
 * missing, ended and reset-link sessions), events through the server-only
 * `service_record_account_event`, the profile picture in R2, and the account
 * through `Backend.deleteOwnAccount` (one transaction around `removeAccount`).
 */

export const DELETE_ACCOUNT_FUNCTION = 'delete-account'

export function deleteAccountDependencies(env: AppEnv, logger?: Pick<FunctionLogger, 'warn'>): DeleteAccountDependencies {
  return {
    verifyUser: async (token) => {
      const access = await backend(env, 'access', token)
      return access ? { id: access.userId } : null
    },
    revokeSessions: async (userId) => { await backend(env, 'revokeSessionsOf', userId) },
    deleteAvatar: async (userId) => { await deleteAccountPictures(env, userId) },
    deleteUser: async (userId) => {
      if (!await backend(env, 'deleteOwnAccount', userId)) throw new Error('The account no longer exists.')
    },
    recordEvent: async (userId, event, result) => {
      const recorded = await backend(env, 'callInternal', 'service_record_account_event', {
        p_user_id: userId, p_event_type: event, p_result: result, p_metadata: {},
      })
      if (!recorded.ok) throw new Error(`service_record_account_event failed: ${recorded.error.code}`)
    },
    // The step and error name only: never the account id.
    onFailure: (step, error) => logger?.warn('account_deletion_step_failed', { step, error_name: error instanceof Error ? error.name : 'UnknownError' }),
  }
}

export function deleteAccountRequest(env: AppEnv, request: DeleteAccountRequest, logger?: Pick<FunctionLogger, 'warn'>): Promise<FunctionResult> {
  return handleDeleteAccount(request, deleteAccountDependencies(env, logger))
}

import type { Backend } from './backend'
import { revokeSharedAccess } from './domain/accounts/reclaim'

/**
 * Connects parts of the backend that must not import each other directly.
 * Called once when the Durable Object starts, and by tests.
 */
export function wireBackend(backend: Backend): Backend {
  // The auth code must not import the sharing and access domains; they are connected here.
  backend.reclaimHook = revokeSharedAccess
  return backend
}

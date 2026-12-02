import type { Envelope } from '../../backend'
import { backend, type AppEnv } from '../../env'
import {
  handleBellScheduleSyncRequest, runBellScheduleSync,
  type BellSyncClaim, type BellSyncDependencies, type BellSyncFinishInput, type BellSyncRequestDependencies, type BellSyncResult,
} from './core'

/**
 * Wires the newsletter sync to the database: claims and finishes runs
 * through the server-only `service_claim_bell_schedule_sync` and
 * `service_finish_bell_schedule_sync` functions (formerly service-role RPC
 * calls from the Edge Function) and checks administrators through the
 * session (formerly `is_current_user_admin`).
 */

export const BELL_SCHEDULE_SYNC_FUNCTION = 'bell-schedule-sync'

/** A failed server-only call, shaped like the Postgres error the Edge Function threw. */
export class BackendCallError extends Error {
  constructor(readonly rpc: string, readonly code: string, message: string) {
    super(message)
    this.name = 'BackendCallError'
  }
}

async function callInternal(env: AppEnv, name: string, args: Record<string, unknown>): Promise<unknown> {
  const result: Envelope<unknown> = await backend(env, 'callInternal', name, args)
  if (!result.ok) throw new BackendCallError(name, result.error.code, result.error.message)
  return result.value
}

export function bellSyncDependencies(env: AppEnv): BellSyncDependencies {
  return {
    geminiApiKey: env.GEMINI_API_KEY?.trim() ?? '',
    claim: async (actorId, trigger, preview) => await callInternal(env, 'service_claim_bell_schedule_sync', {
      p_actor_id: actorId,
      p_trigger: trigger,
      p_preview: preview,
    }) as BellSyncClaim,
    finish: async (input: BellSyncFinishInput) => await callInternal(env, 'service_finish_bell_schedule_sync', {
      p_run_id: input.runId,
      p_status: input.status,
      p_source_hash: input.sourceHash,
      p_source_section: input.sourceSection,
      p_raw_json: input.rawJson,
      p_validated: input.validated,
      p_error: input.error,
      p_timing_ms: input.timingMs,
    }) as Record<string, unknown>,
  }
}

export function bellSyncRequestDependencies(env: AppEnv): BellSyncRequestDependencies {
  return {
    ...bellSyncDependencies(env),
    access: async (token) => {
      const access = await backend(env, 'access', token)
      return access ? { userId: access.userId, admin: access.admin } : null
    },
  }
}

/** The manual (administrator) run over HTTP. */
export function bellScheduleSyncRequest(env: AppEnv, token: string | null, body: unknown): Promise<BellSyncResult> {
  return handleBellScheduleSyncRequest({ token, body }, bellSyncRequestDependencies(env))
}

/**
 * The scheduled run, started by the Worker's cron handler (formerly pg_cron
 * calling `private.invoke_due_bell_schedule_sync()`, which posted to the Edge
 * Function with a shared token). Returns null when the sync is not due; the
 * claim re-checks the due rule atomically, so overlapping ticks cannot run
 * it twice.
 */
export async function runScheduledBellScheduleSync(env: AppEnv, dependencies: BellSyncDependencies = bellSyncDependencies(env)): Promise<BellSyncResult | null> {
  const due = await callInternal(env, 'is_bell_schedule_sync_due', {})
  if (due !== true) return null
  return runBellScheduleSync({ actorId: null, trigger: 'scheduled', preview: false }, dependencies)
}

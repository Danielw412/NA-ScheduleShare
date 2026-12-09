import { backend, type AppEnv } from './env'
import { pruneStoredPreviews } from './share/previews'
import { retryPictureDeletes } from './routes/avatars'
import { reconcileStoredObjects, storage } from './storage/bucket'

/**
 * Scheduled work (Cron Triggers in `wrangler.toml`). These replace the
 * `pg_cron` jobs of the original database.
 */

export const CRON = {
  /** `bell-schedule-sync-due-check`. */
  everyFiveMinutes: '*/5 * * * *',
  /** `app-issue-retention`, plus authentication housekeeping. */
  daily: '17 9 * * *',
} as const

type Job = (env: AppEnv) => Promise<void>

const jobs: Record<string, Job[]> = {
  [CRON.everyFiveMinutes]: [],
  [CRON.daily]: [
    async (env) => { await backend(env, 'pruneAuthState') },
    // `app-issue-retention`: expired samples, stale issues and old ingest windows.
    async (env) => {
      const result = await backend(env, 'callInternal', 'prune_app_issues', {})
      if (!result.ok) throw new Error(`prune_app_issues failed: ${result.error.code}`)
    },
    // Share preview images in R2 not written for 30 days (at most 500 per run; never throws).
    async (env) => { await pruneStoredPreviews(storage(env)) },
    async (env) => { await retryPictureDeletes(env) },
    // Keeps the record of stored bytes behind the R2 free-tier limit accurate (never throws).
    async (env) => { await reconcileStoredObjects(env) },
  ],
}

/** Registers a job for a schedule. Feature modules call this when they are imported by `index.ts`. */
export function registerCronJob(cron: string, job: Job): void {
  (jobs[cron] ??= []).push(job)
}

export async function runScheduled(cron: string, env: AppEnv): Promise<void> {
  if (env.MAINTENANCE_MODE === 'on') return
  if (env.REQUIRE_VERIFIED_IMPORT === 'on' && !await backend(env, 'dataImportCanServe', env.APP_RELEASE ?? null)) return
  for (const job of jobs[cron] ?? []) {
    try {
      await job(env)
    } catch (error) {
      // One failing job must not stop the others; the failure is visible in Worker logs.
      console.error(JSON.stringify({ event: 'cron_job_failed', cron, error_name: error instanceof Error ? error.name : 'UnknownError' }))
    }
  }
}

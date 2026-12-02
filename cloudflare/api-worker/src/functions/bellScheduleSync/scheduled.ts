import { CRON, registerCronJob } from '../../cron'
import type { AppEnv } from '../../env'
import {
  backendIssueReporter, createFunctionLogger, errorFields, releaseOf, sendIssueReport, serverIssueEvent,
} from '../../observability'
import { BELL_SCHEDULE_SYNC_FUNCTION, runScheduledBellScheduleSync } from './index'

/**
 * Registers the scheduled newsletter sync. Every five minutes the Worker asks
 * the database whether the daily run is due and, if so, runs it in-process.
 * Imported for its side effect by `src/index.ts`.
 */

export async function bellScheduleSyncCronJob(env: AppEnv): Promise<void> {
  if (!env.GEMINI_API_KEY) return
  const requestId = crypto.randomUUID()
  const logger = createFunctionLogger(BELL_SCHEDULE_SYNC_FUNCTION, requestId)
  const started = Date.now()
  try {
    const result = await runScheduledBellScheduleSync(env)
    if (!result) return
    const fields = {
      trigger: 'scheduled',
      status: result.status,
      claimed: result.body.claimed,
      error_code: result.body.error,
      duration_ms: Date.now() - started,
    }
    if (result.status >= 500) logger.warn('scheduled_run_returned_server_error', fields)
    else logger.info('scheduled_run_completed', fields)
  } catch (error) {
    logger.error('scheduled_run_failed', { duration_ms: Date.now() - started, ...errorFields(error) })
    await sendIssueReport(backendIssueReporter(env), serverIssueEvent(BELL_SCHEDULE_SYNC_FUNCTION, requestId, error, releaseOf(env)), logger)
    throw error
  }
}

registerCronJob(CRON.everyFiveMinutes, bellScheduleSyncCronJob)

import { Roles, type RpcModule } from '../../rpc/registry'
import {
  claimNextScheduleEngineJob, completeScheduleEngineJob, failScheduleEngineJob, heartbeatScheduleEngineJob,
  listScheduleEngineJobsForWorker, recordScheduleEngineNotification,
} from './queue'
import {
  adminListScheduleEngineJobs, cancelMyScheduleEngineJob, createScheduleEngineJob, getMyLatestScheduleEngineJob,
  listMyScheduleEngineJobs,
} from './requests'
import { getScheduleEngineWorkerInput } from './workerInput'
import { applyScheduleEnginePrediction } from './apply'

/**
 * Schedule Engine: students queue requests to swap courses, the operator's
 * laptop worker (service key over HTTP) claims and answers them, and the
 * student applies a prediction (`apply.ts`).
 */

/** Functions callable over HTTP (`POST /rpc/<name>`). */
export const rpcs: RpcModule = {
  // ---------------------------------------------------------- students and administrators
  create_schedule_engine_job: {
    roles: Roles.user,
    handler: (ctx, args) => createScheduleEngineJob(
      ctx,
      args.json('p_replacements'),
      args.bool('p_email_notification', { default: true }),
    ),
  },
  cancel_my_schedule_engine_job: {
    roles: Roles.user,
    handler: (ctx, args) => cancelMyScheduleEngineJob(ctx, args.uuid('p_job_id')),
  },
  get_my_latest_schedule_engine_job: {
    roles: Roles.user,
    handler: (ctx) => getMyLatestScheduleEngineJob(ctx),
  },
  list_my_schedule_engine_jobs: {
    roles: Roles.user,
    handler: (ctx, args) => listMyScheduleEngineJobs(ctx, args.int('p_limit', { default: 25 })),
  },
  apply_schedule_engine_prediction: {
    roles: Roles.user,
    handler: (ctx, args) => applyScheduleEnginePrediction(ctx, args.uuid('p_job_id'), args.smallint('p_rank')),
  },
  admin_list_schedule_engine_jobs: {
    roles: Roles.user,
    handler: (ctx, args) => adminListScheduleEngineJobs(ctx, args.int('p_limit', { default: 100 })),
  },

  // ---------------------------------------------------------- the laptop worker (service key)
  claim_next_schedule_engine_job: {
    roles: Roles.service,
    handler: (ctx, args) => claimNextScheduleEngineJob(ctx, args.text('p_worker_id')),
  },
  get_schedule_engine_worker_input: {
    roles: Roles.service,
    handler: (ctx, args) => {
      const jobId = args.uuid('p_job_id')
      const workerId = args.text('p_worker_id')
      return getScheduleEngineWorkerInput(ctx, jobId, workerId)
    },
  },
  heartbeat_schedule_engine_job: {
    roles: Roles.service,
    handler: (ctx, args) => {
      const jobId = args.uuid('p_job_id')
      const workerId = args.text('p_worker_id')
      return heartbeatScheduleEngineJob(ctx, jobId, workerId)
    },
  },
  // Two overloads: (p_job_id, p_worker_id, p_results) passes a NULL reason to the four-parameter version.
  complete_schedule_engine_job: {
    roles: Roles.service,
    handler: (ctx, args) => {
      const withReason = args.names().includes('p_no_valid_schedule_reason')
      const jobId = args.uuid('p_job_id')
      const workerId = args.text('p_worker_id')
      const results = args.json('p_results')
      const reason = withReason ? args.text('p_no_valid_schedule_reason') : null
      return completeScheduleEngineJob(ctx, jobId, workerId, results, reason)
    },
  },
  fail_schedule_engine_job: {
    roles: Roles.service,
    handler: (ctx, args) => {
      const jobId = args.uuid('p_job_id')
      const workerId = args.text('p_worker_id')
      const message = args.text('p_error_message')
      return failScheduleEngineJob(ctx, jobId, workerId, message)
    },
  },
  record_schedule_engine_notification: {
    roles: Roles.service,
    handler: (ctx, args) => {
      const jobId = args.uuid('p_job_id')
      const workerId = args.text('p_worker_id')
      const sent = args.bool('p_sent')
      const message = args.text('p_error_message', { default: null })
      return recordScheduleEngineNotification(ctx, jobId, workerId, sent, message)
    },
  },
  list_schedule_engine_jobs_for_worker: {
    roles: Roles.service,
    handler: (ctx, args) => listScheduleEngineJobsForWorker(ctx, args.int('p_limit', { default: 100 })),
  },
}

/** Server-only functions: reachable in-process by the Worker, never routed over HTTP. */
export const internalRpcs: RpcModule = {}

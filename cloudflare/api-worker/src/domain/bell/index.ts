import type { Ctx } from '../../core/context'
import type { Args } from '../../core/values'
import { Roles, type RpcModule } from '../../rpc/registry'
import {
  adminArchiveBellSchedule, adminBulkAssignSchoolDays, adminClearSchoolDayOverrides, adminGetBellScheduleSettings,
  adminListBellScheduleSyncRuns, adminListBellSchedules, adminListSchoolDays, adminSaveBellSchedule, adminUnlockSchoolDayOverrides,
  adminUpdateBellScheduleSettings,
} from './admin'
import { castDate } from './pgText'
import { isBellScheduleSyncDue, serviceClaimBellScheduleSync, serviceFinishBellScheduleSync } from './sync'
import { getBellScheduleWindow, getMyBellScheduleWindow } from './window'

/**
 * The bell schedule: definitions and their blocks, the per-day campus
 * assignments, the live window students and visitors read, and the
 * bookkeeping of the newsletter sync.
 */

export { isBellScheduleSyncDue } from './sync'

/** A `date[]` parameter: PostgREST converted each element with the date input function before the call. */
function dateArray(ctx: Ctx, args: Args, name: string): (string | null)[] | null {
  const values = args.textArray(name)
  return values === null ? null : values.map((value) => (value === null ? null : castDate(value, ctx.now)))
}

/** Functions callable over HTTP (`POST /rpc/<name>`). */
export const rpcs: RpcModule = {
  get_my_bell_schedule_window: {
    roles: Roles.user,
    handler: (ctx, args) => getMyBellScheduleWindow(ctx, args.date('p_start_date'), args.int('p_days')),
  },
  get_guest_bell_schedule_window: {
    roles: Roles.anonOrUser,
    handler: (ctx, args) => getBellScheduleWindow(
      ctx,
      args.date('p_start_date'),
      args.int('p_days'),
      args.text('p_campus', { default: 'NASH' }),
    ),
  },
  admin_list_bell_schedules: {
    roles: Roles.user,
    handler: (ctx) => adminListBellSchedules(ctx),
  },
  admin_save_bell_schedule: {
    roles: Roles.user,
    handler: (ctx, args) => adminSaveBellSchedule(ctx, args.json('p_schedule')),
  },
  admin_archive_bell_schedule: {
    roles: Roles.user,
    handler: (ctx, args) => adminArchiveBellSchedule(ctx, args.uuid('p_schedule_id')),
  },
  admin_get_bell_schedule_settings: {
    roles: Roles.user,
    handler: (ctx) => adminGetBellScheduleSettings(ctx),
  },
  admin_update_bell_schedule_settings: {
    roles: Roles.user,
    handler: (ctx, args) => adminUpdateBellScheduleSettings(ctx, args.json('p_settings')),
  },
  admin_list_school_days: {
    roles: Roles.user,
    handler: (ctx, args) => adminListSchoolDays(ctx, args.date('p_start_date'), args.int('p_days')),
  },
  admin_bulk_assign_school_days: {
    roles: Roles.user,
    handler: (ctx, args) => adminBulkAssignSchoolDays(
      ctx,
      dateArray(ctx, args, 'p_dates'),
      args.textArray('p_campuses'),
      args.text('p_day_type'),
      args.bool('p_no_school'),
      args.uuid('p_schedule_id'),
    ),
  },
  admin_clear_school_day_overrides: {
    roles: Roles.user,
    handler: (ctx, args) => adminClearSchoolDayOverrides(ctx, dateArray(ctx, args, 'p_dates'), args.textArray('p_campuses')),
  },
  admin_unlock_school_day_overrides: {
    roles: Roles.user,
    handler: (ctx, args) => adminUnlockSchoolDayOverrides(ctx, dateArray(ctx, args, 'p_dates'), args.textArray('p_campuses')),
  },
  admin_list_bell_schedule_sync_runs: {
    roles: Roles.user,
    handler: (ctx, args) => adminListBellScheduleSyncRuns(ctx, args.int('p_limit', { default: 25 })),
  },
}

/**
 * Server-only functions: reachable in-process by the Worker, never routed
 * over HTTP. The newsletter sync (formerly the `bell-schedule-sync` Edge
 * Function) claims and finishes its runs through these.
 */
export const internalRpcs: RpcModule = {
  // The Worker's five-minute cron asks this before running the scheduled sync
  // (the decision of `private.invoke_due_bell_schedule_sync()`).
  is_bell_schedule_sync_due: {
    roles: Roles.service,
    handler: (ctx) => isBellScheduleSyncDue(ctx),
  },
  service_claim_bell_schedule_sync: {
    roles: Roles.service,
    handler: (ctx, args) => serviceClaimBellScheduleSync(
      ctx,
      args.uuid('p_actor_id'),
      args.text('p_trigger'),
      args.bool('p_preview', { default: false }),
    ),
  },
  service_finish_bell_schedule_sync: {
    roles: Roles.service,
    handler: (ctx, args) => serviceFinishBellScheduleSync(
      ctx,
      args.uuid('p_run_id'),
      args.text('p_status'),
      args.text('p_source_hash'),
      args.text('p_source_section'),
      args.json('p_raw_json'),
      args.json('p_validated'),
      args.text('p_error'),
      args.int('p_timing_ms'),
    ),
  },
}

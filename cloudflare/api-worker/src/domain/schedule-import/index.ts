import { Roles, type RpcModule } from '../../rpc/registry'
import { scheduleImportCatalog, scheduleImportClasses } from './catalog'
import { adminDeleteScheduleImportDiagnostic, adminListScheduleImportDiagnostics, recordScheduleImportDiagnostic } from './diagnostics'
import { recordScheduleImportBackendEvent, recordScheduleImportEvent } from './events'
import { scheduleImportGuestMatchCount, scheduleImportPrepare, scheduleImportPrepareGuest } from './prepare'
import {
  adminListScheduleImportModels, adminUpdateScheduleImportProgressDuration, adminUpdateScheduleImportRetrySetting,
  adminUpdateScheduleImportSettings, getScheduleImportUiSettings,
} from './settings'

export { importCourseNames } from './courseNames'
export { importSlotKey, learnCourseAliasesFromImportMetadata } from './learning'
export { consumeScheduleImportRateLimit } from './prepare'

/**
 * Screenshot import, database side: admission and rate limits
 * (`prepare.ts`), the importer configuration (`settings.ts`), developer-mode
 * diagnostics (`diagnostics.ts`), activity events and alias learning
 * (`events.ts`, `learning.ts`), and the catalogue reads the Worker's import
 * route needs (`catalog.ts`). Replacing a schedule from reviewed rows lives in
 * `schedule/importReplace.ts`.
 */

/** Functions callable over HTTP (`POST /rpc/<name>`). */
export const rpcs: RpcModule = {
  // `public.schedule_import_prepare` (security invoker; only signed-in users could reach `private`).
  schedule_import_prepare: {
    roles: Roles.user,
    handler: (ctx, args) => scheduleImportPrepare(
      ctx,
      args.bool('p_developer_mode', { default: false }),
      args.text('p_model_id', { default: null }),
      args.text('p_thinking_level', { default: null }),
    ),
  },
  // `public.get_schedule_import_ui_settings` (security definer, granted to anon and authenticated).
  get_schedule_import_ui_settings: {
    roles: Roles.anonOrUser,
    handler: (ctx) => getScheduleImportUiSettings(ctx),
  },
  record_schedule_import_event: {
    roles: Roles.user,
    handler: (ctx, args) => {
      recordScheduleImportEvent(
        ctx,
        args.text('p_event_type'),
        args.uuid('p_import_id'),
        args.text('p_result', { default: null }),
        args.json('p_metadata', { default: {} }),
      )
      return null
    },
  },
  record_schedule_import_diagnostic: {
    roles: Roles.user,
    handler: (ctx, args) => recordScheduleImportDiagnostic(ctx, {
      status: args.text('p_status'),
      modelId: args.text('p_model_id'),
      thinkingLevel: args.text('p_thinking_level'),
      outputTokenLimit: args.int('p_output_token_limit'),
      prompt: args.text('p_prompt'),
      rawOutput: args.text('p_raw_output'),
      parsedOutput: args.json('p_parsed_output'),
      validationErrors: args.json('p_validation_errors'),
      providerError: args.json('p_provider_error'),
      timingMs: args.int('p_timing_ms'),
      imageMetadata: args.json('p_image_metadata'),
    }),
  },
  admin_list_schedule_import_diagnostics: {
    roles: Roles.user,
    handler: (ctx) => adminListScheduleImportDiagnostics(ctx),
  },
  admin_delete_schedule_import_diagnostic: {
    roles: Roles.user,
    handler: (ctx, args) => {
      adminDeleteScheduleImportDiagnostic(ctx, args.uuid('p_diagnostic_id'))
      return null
    },
  },
  admin_list_schedule_import_models: {
    roles: Roles.user,
    handler: (ctx) => adminListScheduleImportModels(ctx),
  },
  admin_update_schedule_import_settings: {
    roles: Roles.user,
    handler: (ctx, args) => {
      adminUpdateScheduleImportSettings(ctx, args.text('p_model_id'), args.text('p_thinking_level'), args.int('p_output_token_limit'))
      return null
    },
  },
  admin_update_schedule_import_progress_duration: {
    roles: Roles.user,
    handler: (ctx, args) => {
      adminUpdateScheduleImportProgressDuration(ctx, args.int('p_progress_bar_duration_ms'))
      return null
    },
  },
  admin_update_schedule_import_retry_setting: {
    roles: Roles.user,
    handler: (ctx, args) => {
      adminUpdateScheduleImportRetrySetting(ctx, args.bool('p_retry_incomplete_results'))
      return null
    },
  },
}

/** Server-only functions: reachable in-process by the Worker, never routed over HTTP. */
export const internalRpcs: RpcModule = {
  // Granted only to service_role: the import Edge Function called these with the service key.
  schedule_import_prepare_guest: {
    roles: Roles.service,
    handler: (ctx, args) => scheduleImportPrepareGuest(ctx, args.text('p_guest_key')),
  },
  schedule_import_guest_match_count: {
    roles: Roles.service,
    handler: (ctx, args) => scheduleImportGuestMatchCount(ctx, args.uuidArray('p_class_ids')),
  },
  record_schedule_import_backend_event: {
    roles: Roles.service,
    handler: (ctx, args) => {
      recordScheduleImportBackendEvent(
        ctx,
        args.uuid('p_user_id'),
        args.uuid('p_import_id'),
        args.text('p_result'),
        args.json('p_metadata', { default: {} }),
      )
      return null
    },
  },

  // Port-only: replaces `loadCatalog` in supabase/functions/schedule-import/index.ts, which selected
  // `course_names` (with embedded `course_name_aliases`) directly.
  schedule_import_catalog: {
    roles: Roles.service,
    handler: (ctx) => scheduleImportCatalog(ctx),
  },
  // Port-only: replaces `loadClasses` in the same file, which selected `classes` (with embedded
  // `class_meeting_slots`) directly.
  schedule_import_classes: {
    roles: Roles.service,
    handler: (ctx, args) => scheduleImportClasses(ctx, args.uuidArray('p_course_name_ids')),
  },
}

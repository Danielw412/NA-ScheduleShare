import type { ScenarioBackend } from '../support/scenario'

/** Shared queries for the screenshot-import scenarios. */

/** Administrator audit rows, oldest first. */
export const AUDIT = {
  pg: `select administrator_id, action_type, target_type, target_id, before_values, after_values, reason
       from public.audit_logs order by created_at, action_type`,
  sqlite: `select administrator_id, action_type, target_type, target_id, before_values, after_values, reason
           from audit_logs order by created_at, action_type`,
}

/** Activity-log rows of the import and admin categories (plus learned aliases), oldest first. */
export const IMPORT_EVENTS = {
  pg: `select log_category, event_type, actor_user_id, actor_name, subject_user_id, subject_name, target_type, target_id, result, metadata
       from public.event_logs where log_category in ('import', 'admin') order by created_at, event_type, target_id`,
  sqlite: `select log_category, event_type, actor_user_id, actor_name, subject_user_id, subject_name, target_type, target_id, result, metadata
           from event_logs where log_category in ('import', 'admin') order by created_at, event_type, target_id`,
}

/** The importer settings row as stored. */
export const SETTINGS = {
  pg: `select active_model_id, thinking_level, output_token_limit, rate_limit_max, rate_limit_window_seconds, diagnostic_retention_seconds,
              updated_by, progress_bar_duration_ms, retry_incomplete_results::int as retry_incomplete_results
       from private.schedule_import_settings`,
  sqlite: `select active_model_id, thinking_level, output_token_limit, rate_limit_max, rate_limit_window_seconds, diagnostic_retention_seconds,
                  updated_by, progress_bar_duration_ms, retry_incomplete_results
           from schedule_import_settings`,
}

/** Changes the importer settings with privileged SQL (no audit, no triggers that matter). */
export async function setSettings(backend: ScenarioBackend, column: 'rate_limit_max' | 'diagnostic_retention_seconds', value: number): Promise<void> {
  await backend.sql({
    pg: `update private.schedule_import_settings set ${column} = $1`,
    sqlite: `update schedule_import_settings set ${column} = ?`,
  }, [value])
}

/** Changes one capability flag of a model with privileged SQL. */
export async function setModelFlag(backend: ScenarioBackend, modelId: string, column: 'enabled' | 'supports_image_input' | 'supports_structured_output', value: boolean): Promise<void> {
  await backend.sql({
    pg: `update private.schedule_import_models set ${column} = $2 where model_id = $1`,
    sqlite: `update schedule_import_models set ${column} = ?2 where model_id = ?1`,
  }, [modelId, value])
}

export const GUEST_KEY = 'b'.repeat(64)

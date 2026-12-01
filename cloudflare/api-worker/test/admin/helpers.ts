import type { ScenarioBackend } from '../support/scenario'

/**
 * Shared fixtures and inspection queries for the administrator scenarios.
 * Fixture changes are made with activity logging off on Postgres, because the
 * port's raw SQL logs nothing.
 */

/**
 * Runs one fixture change on both databases. `pg` must be literal SQL (it
 * runs inside a `DO` block); `sqlite` is one statement or several, each
 * bound to `params`.
 */
export async function quiet(backend: ScenarioBackend, pg: string, sqlite: string | string[], params: unknown[] = []): Promise<void> {
  if (backend.kind === 'oracle') {
    await backend.sql({ pg: `do $fixture$ begin perform set_config('app.suppress_event_logs', 'on', true); ${pg}; end $fixture$`, sqlite: '' })
    return
  }
  for (const statement of Array.isArray(sqlite) ? sqlite : [sqlite]) await backend.sql({ pg: '', sqlite: statement }, params)
}

const EVENT_COLUMNS = 'event_type, log_category, actor_user_id, subject_user_id, target_type, target_id, result, metadata, actor_name, subject_name'

/**
 * Every activity-log row except the seeded maintenance row, oldest first.
 * Rows written by one call share a timestamp; the remaining keys order them
 * deterministically on both backends.
 */
export const EVENT_LOG = {
  pg: `select ${EVENT_COLUMNS} from public.event_logs where event_type <> 'redundant_logs_pruned'
       order by created_at, event_type, subject_user_id nulls first, target_id nulls first`,
  sqlite: `select ${EVENT_COLUMNS} from event_logs where event_type <> 'redundant_logs_pruned'
           order by created_at, event_type, subject_user_id nulls first, target_id nulls first`,
}

export const AUDIT_LOG = {
  pg: `select administrator_id::text as administrator_id, action_type, target_type, target_id, before_values, after_values, reason
       from public.audit_logs order by created_at, action_type`,
  sqlite: `select administrator_id, action_type, target_type, target_id, before_values, after_values, reason
           from audit_logs order by created_at, action_type`,
}

/** Flags are rendered as text so Postgres booleans and SQLite integers compare equal. */
export const MODERATION = {
  pg: `select user_id::text as user_id, case when suspended_at is null then 'no' else 'yes' end as suspended,
              suspended_by::text as suspended_by, suspension_reason, case when deleted_at is null then 'no' else 'yes' end as deleted
       from private.account_moderation order by user_id`,
  sqlite: `select user_id, case when suspended_at is null then 'no' else 'yes' end as suspended,
                  suspended_by, suspension_reason, case when deleted_at is null then 'no' else 'yes' end as deleted
           from account_moderation order by user_id`,
}

export const ROLES = {
  pg: `select user_id::text as user_id, role::text as role, granted_by::text as granted_by from private.user_roles order by user_id`,
  sqlite: 'select user_id, role, granted_by from user_roles order by user_id',
}

export const ACCOUNTS = {
  pg: 'select id::text as id from auth.users order by id',
  sqlite: 'select id from auth_users order by id',
}

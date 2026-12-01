import { bool } from '../../core/values'
import type { ModerationRow } from '../../tables/accountModeration'
import type { ProfileRow } from '../../tables/profiles'

/**
 * `to_jsonb(row)` for the rows the administrator tools snapshot into the
 * audit trail. Booleans are JSON booleans, as jsonb rendered them.
 */

export function profileJson(row: ProfileRow): Record<string, unknown> {
  return {
    id: row.id,
    full_name: row.full_name,
    normalized_name: row.normalized_name,
    grade: row.grade,
    privacy_setting: row.privacy_setting,
    onboarding_completed: bool(row.onboarding_completed),
    created_at: row.created_at,
    updated_at: row.updated_at,
    students_visited_at: row.students_visited_at,
    last_login_at: row.last_login_at,
    last_active_at: row.last_active_at,
  }
}

export function moderationJson(row: ModerationRow): Record<string, unknown> {
  return {
    user_id: row.user_id,
    suspended_at: row.suspended_at,
    suspended_by: row.suspended_by,
    suspension_reason: row.suspension_reason,
    deleted_at: row.deleted_at,
    updated_at: row.updated_at,
  }
}

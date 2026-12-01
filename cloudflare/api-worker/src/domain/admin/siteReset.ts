import type { Ctx } from '../../core/context'
import { raise, SqlState } from '../../core/errors'
import { withSuppressedEventLogs } from '../../core/eventLog'
import { requireSuperAdmin } from '../../core/guards'
import { getModeration, insertModeration, updateModeration } from '../../tables/accountModeration'
import { deleteClass } from '../../tables/classes'
import { getProfile, updateProfile } from '../../tables/profiles'
import { removeAccount } from './accountRemoval'

/**
 * The new-school-year reset: everything except the resetting elevated
 * administrator's account, the course catalogue, and the bell schedule
 * configuration is removed.
 */

export interface SiteResetPreview {
  accounts: number
  profiles: number
  classes: number
  course_names: number
  enrollments: number
  reports: number
  profile_pictures: number
  calendar_assignments: number
  sync_runs: number
}

type ResetCounts = Omit<SiteResetPreview, 'profile_pictures'>

function resetCounts(ctx: Ctx, actorId: string): ResetCounts {
  return ctx.db.get<ResetCounts>(
    `SELECT
       (SELECT count(*) FROM auth_users WHERE id <> ?) AS accounts,
       (SELECT count(*) FROM profiles) AS profiles,
       (SELECT count(*) FROM classes) AS classes,
       0 AS course_names,
       (SELECT count(*) FROM class_enrollments) AS enrollments,
       (SELECT count(*) FROM reports) AS reports,
       (SELECT count(*) FROM school_day_assignments) AS calendar_assignments,
       (SELECT count(*) FROM bell_schedule_sync_runs) AS sync_runs`,
    actorId,
  ) as ResetCounts
}

/**
 * `private.get_site_reset_preview`: what a reset would remove.
 *
 * `profile_pictures` counted `storage.objects` in the `profile-pictures`
 * bucket. Pictures now live in R2, which the database cannot see, so the
 * count here is 0; the Worker route that serves this RPC must supply the R2
 * object count.
 */
export function getSiteResetPreview(ctx: Ctx): SiteResetPreview[] {
  const actorId = requireSuperAdmin(ctx)
  const counts = resetCounts(ctx, actorId)
  return [{
    accounts: counts.accounts, profiles: counts.profiles, classes: counts.classes, course_names: counts.course_names,
    enrollments: counts.enrollments, reports: counts.reports, profile_pictures: 0,
    calendar_assignments: counts.calendar_assignments, sync_runs: counts.sync_runs,
  }]
}

export const SITE_RESET_CONFIRMATION = 'RESET SCHEDULESHARE KEEP MY ADMIN ACCOUNT AND COURSE NAMES'

/**
 * `private.reset_site_data`: runs the reset on behalf of `actorId` (an
 * elevated administrator verified by the caller) and returns what was
 * removed. Activity logging is off while it runs; one `site_reset_completed`
 * row is written at the end.
 */
export function resetSiteData(ctx: Ctx, actorId: string | null, confirmation: string | null): ResetCounts {
  requireSuperAdmin(ctx, actorId)
  const actor = actorId as string
  // A NULL confirmation makes the comparison NULL, which does not raise.
  if (confirmation !== null && confirmation !== SITE_RESET_CONFIRMATION) raise(SqlState.invalidParameter, 'site_reset_confirmation_mismatch')
  const actorSnapshot = getProfile(ctx, actor)?.full_name ?? null
  const providerName = ctx.db.get<{ provider_name: string | null }>('SELECT provider_name FROM auth_users WHERE id = ?', actor)
  if (!providerName) raise(SqlState.notFound, 'site_reset_actor_not_found')
  // coalesce(nullif(full_name, ''), nullif(name, ''), 'New Student') from the identity provider's metadata.
  const actorInitialName = providerName.provider_name === null || providerName.provider_name === '' ? 'New Student' : providerName.provider_name

  const counts = resetCounts(ctx, actor)
  withSuppressedEventLogs(ctx, () => {
    clearSiteData(ctx, actor)
    resetActorAccount(ctx, actor, actorInitialName)
  })
  // A direct insert in the original, so the name is the pre-reset snapshot and the metadata is not sanitized.
  ctx.db.run(
    `INSERT INTO event_logs (id, log_category, event_type, actor_user_id, actor_name, target_type, result, metadata, created_at)
     VALUES (?, 'admin', 'site_reset_completed', ?, ?, 'site', 'succeeded', ?, ?)`,
    ctx.newId(), actor, actorSnapshot, JSON.stringify(counts), ctx.now,
  )
  return counts
}

function clearSiteData(ctx: Ctx, actorId: string): void {
  // A picture can finish uploading after the R2 listing. Retire every selected key
  // and cancel in-flight publications in the same transaction as the database reset.
  ctx.db.run("UPDATE _picture_writes SET state = 'cancel' WHERE state = 'uploading'")
  ctx.db.run("INSERT OR IGNORE INTO _picture_writes (object_key, state) SELECT object_key, 'delete' FROM _picture_objects WHERE object_key IS NOT NULL")
  ctx.db.run('DELETE FROM _picture_objects')
  ctx.db.run('INSERT INTO _picture_objects (user_id, object_key) VALUES (?, NULL)', actorId)
  ctx.db.run('UPDATE _cutover SET picture_revision = picture_revision + 1')
  // These tables had no row triggers.
  ctx.db.run('DELETE FROM school_day_assignments')
  ctx.db.run('DELETE FROM bell_schedule_sync_runs')
  ctx.db.run('UPDATE school_year_settings SET last_scheduled_claim_date = NULL WHERE singleton = 1')
  ctx.db.run('DELETE FROM reports')
  // Access requests, grants and share links had INSERT/UPDATE triggers only.
  ctx.db.run('DELETE FROM schedule_access_requests')
  ctx.db.run('DELETE FROM schedule_access_grants')
  ctx.db.run('DELETE FROM schedule_share_links')
  for (const { id } of ctx.db.all<{ id: string }>('SELECT id FROM classes ORDER BY id')) deleteClass(ctx, id)
  // schedule_change_history had an INSERT trigger only; the rest had none.
  ctx.db.run('DELETE FROM schedule_change_history')
  ctx.db.run('DELETE FROM schedule_import_diagnostic_logs')
  ctx.db.run('DELETE FROM schedule_import_rate_limits')
  ctx.db.run('DELETE FROM schedule_import_guest_rate_limits')
  ctx.db.run('DELETE FROM rate_limit_events')
  ctx.db.run('DELETE FROM user_activity_metrics')
  for (const { id } of ctx.db.all<{ id: string }>('SELECT id FROM auth_users WHERE id <> ? ORDER BY id', actorId)) removeAccount(ctx, id)
}

/** The retained account returns to its first-run state and keeps (or regains) administrator access. */
function resetActorAccount(ctx: Ctx, actorId: string, initialName: string): void {
  updateProfile(ctx, actorId, {
    full_name: initialName, grade: null, privacy_setting: 'classmates', onboarding_completed: false,
    students_visited_at: null, last_login_at: null, last_active_at: null,
  }, { mode: 'definer' })
  // `created_at = clock_timestamp()` in the same UPDATE; `updateProfile` has no field for it and the column has no trigger.
  ctx.db.run('UPDATE profiles SET created_at = ? WHERE id = ?', ctx.clock(), actorId)

  // insert ... on conflict (user_id) do update: the conflict path is an UPDATE through the moderation triggers.
  if (getModeration(ctx, actorId)) {
    updateModeration(ctx, actorId, { suspended_at: null, suspended_by: null, suspension_reason: null, deleted_at: null })
  } else {
    insertModeration(ctx, actorId)
  }
  ctx.db.run(
    `INSERT INTO user_roles (user_id, role, granted_by, granted_at) VALUES (?, 'administrator', ?, ?) ON CONFLICT (user_id) DO NOTHING`,
    actorId, actorId, ctx.now,
  )
}

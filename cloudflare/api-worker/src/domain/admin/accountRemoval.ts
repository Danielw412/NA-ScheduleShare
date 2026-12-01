import type { Ctx } from '../../core/context'
import { deleteAuthUser } from '../../auth/store'
import { updateModeration } from '../../tables/accountModeration'
import { deleteEnrollmentsForStudent } from '../../tables/classEnrollments'
import { updateClass } from '../../tables/classes'
import { updateCourseName } from '../../tables/courseNames'

/**
 * `delete from auth.users where id = <user>`, with the side effects Postgres
 * produced on the way through the foreign keys (SCHEMA_NOTES.md (d).1).
 *
 * SQLite applies the same CASCADE and SET NULL actions, but runs none of the
 * application logic the original row triggers attached to them:
 *  - the student's enrollments cascaded and `capture_enrollment_event` logged
 *    each active one (`deleteEnrollmentsForStudent`);
 *  - `ON DELETE SET NULL` on `classes.created_by`, `course_names.created_by`,
 *    `account_moderation.suspended_by` and `schedule_import_settings.updated_by`
 *    was an UPDATE that fired `set_updated_at` (and capture triggers that log
 *    nothing for these columns). Those rows are updated through their helpers
 *    first, so `updated_at` moves exactly as it did.
 * Every other cascade target had no row trigger and is left to SQLite.
 */
export function removeAccount(ctx: Ctx, userId: string): void {
  ctx.db.run("INSERT OR IGNORE INTO _picture_writes (object_key, state) SELECT object_key, 'delete' FROM _picture_objects WHERE user_id = ? AND object_key IS NOT NULL", userId)
  ctx.db.run('DELETE FROM _picture_objects WHERE user_id = ?', userId)
  releaseReferences(ctx, userId)
  deleteEnrollmentsForStudent(ctx, userId, () => {
    deleteAuthUser(ctx, userId)
  })
}

function releaseReferences(ctx: Ctx, userId: string): void {
  for (const { id } of ctx.db.all<{ id: string }>('SELECT id FROM classes WHERE created_by = ? ORDER BY id', userId)) {
    updateClass(ctx, id, { created_by: null })
  }
  for (const { id } of ctx.db.all<{ id: string }>('SELECT id FROM course_names WHERE created_by = ? ORDER BY id', userId)) {
    updateCourseName(ctx, id, { created_by: null })
  }
  for (const { user_id } of ctx.db.all<{ user_id: string }>(
    'SELECT user_id FROM account_moderation WHERE suspended_by = ? AND user_id <> ? ORDER BY user_id', userId, userId,
  )) {
    updateModeration(ctx, user_id, { suspended_by: null })
  }
  // `schedule_import_settings` has no write helper: its only trigger was `set_updated_at`.
  ctx.db.run('UPDATE schedule_import_settings SET updated_by = NULL, updated_at = ? WHERE updated_by = ?', ctx.now, userId)
}

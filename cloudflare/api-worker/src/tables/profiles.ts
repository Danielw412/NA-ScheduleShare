import type { Ctx } from '../core/context'
import { raise, SqlState } from '../core/errors'
import { writeEventLog } from '../core/eventLog'
import { isAdmin } from '../core/guards'
import { charLength, normalizeDisplay, normalizeSearch } from '../core/normalize'

/**
 * Write helpers for `profiles`. Every insert and update of this table goes
 * through here, because this is where the original table triggers live:
 *
 *  - `profiles_normalize` (BEFORE INSERT OR UPDATE OF full_name)
 *  - `profiles_enforce_admin_grade_changes` (BEFORE UPDATE OF grade)
 *  - `profiles_set_updated_at` (BEFORE UPDATE)
 *  - `profiles_capture_events` (AFTER INSERT OR UPDATE)
 */

export type PrivacySetting = 'private' | 'classmates' | 'school'
export const PRIVACY_SETTINGS = ['private', 'classmates', 'school'] as const

export interface ProfileRow {
  id: string
  full_name: string
  normalized_name: string
  grade: number | null
  privacy_setting: PrivacySetting
  onboarding_completed: number
  created_at: string
  updated_at: string
  students_visited_at: string | null
  last_login_at: string | null
  last_active_at: string | null
}

export interface ProfilePatch {
  /** NULL is normalized to an empty name by the normalize trigger and then fails the length check. */
  full_name?: string | null
  grade?: number | null
  /** NULL violates the column's NOT NULL constraint. */
  privacy_setting?: PrivacySetting | null
  onboarding_completed?: boolean
  students_visited_at?: string | null
  last_login_at?: string | null
  last_active_at?: string | null
}

export interface ProfileWriteOptions {
  /**
   * How the write reached the table in the original system:
   *  - `definer`: from a server function that ran with the owner's rights
   *    (administrator tools, sign-up). Grade changes are allowed.
   *  - `direct`: the signed-in user editing their own row. A grade may only
   *    be set once, as part of completing onboarding, unless the user is an
   *    administrator.
   */
  mode: 'definer' | 'direct'
}

function assertNameLength(fullName: string): void {
  const length = charLength(fullName)
  if (length < 2 || length > 100) raise(SqlState.check, 'new row violates check constraint', { details: 'profiles_full_name_check' })
}

export function getProfile(ctx: Ctx, id: string): ProfileRow | undefined {
  return ctx.db.get<ProfileRow>('SELECT * FROM profiles WHERE id = ?', id)
}

/** Inserts a profile (no-op when one exists, as `on conflict (id) do nothing`). Returns whether a row was created. */
export function insertProfile(ctx: Ctx, input: { id: string; fullName: string }): boolean {
  const fullName = normalizeDisplay(input.fullName)
  assertNameLength(fullName)
  const result = ctx.db.run(
    `INSERT INTO profiles (id, full_name, normalized_name, created_at, updated_at) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (id) DO NOTHING`,
    input.id, fullName, normalizeSearch(fullName), ctx.now, ctx.now,
  )
  if (result.changes === 0) return false
  writeEventLog(ctx, {
    category: 'security', name: 'account_created', actorId: input.id, subjectId: input.id,
    targetType: 'user', targetId: input.id, result: 'succeeded', metadata: {},
  })
  return true
}

/**
 * Updates one profile and returns the new row, or undefined when the profile
 * does not exist. Only the keys present in `patch` are written.
 */
export function updateProfile(ctx: Ctx, id: string, patch: ProfilePatch, options: ProfileWriteOptions): ProfileRow | undefined {
  const old = getProfile(ctx, id)
  if (!old) return undefined
  const next: ProfileRow = { ...old }

  if (patch.full_name !== undefined) {
    next.full_name = normalizeDisplay(patch.full_name)
    next.normalized_name = normalizeSearch(next.full_name)
  }
  if (patch.grade !== undefined) next.grade = patch.grade
  if (patch.privacy_setting !== undefined && patch.privacy_setting !== null) next.privacy_setting = patch.privacy_setting
  if (patch.onboarding_completed !== undefined) next.onboarding_completed = patch.onboarding_completed ? 1 : 0
  if (patch.students_visited_at !== undefined) next.students_visited_at = patch.students_visited_at
  if (patch.last_login_at !== undefined) next.last_login_at = patch.last_login_at
  if (patch.last_active_at !== undefined) next.last_active_at = patch.last_active_at

  // Triggers ran before constraints were checked, so the grade rule wins over a check violation.
  // profiles_enforce_admin_grade_changes
  if (patch.grade !== undefined && old.grade !== next.grade && options.mode === 'direct') {
    const actorId = ctx.userId
    const onboardingStep = actorId === id && old.grade === null && next.grade !== null
      && old.onboarding_completed === 0 && next.onboarding_completed === 1
    if (!onboardingStep && !(actorId !== null && isAdmin(ctx, actorId))) {
      raise(SqlState.forbidden, 'grade_changes_require_administrator')
    }
  }

  // Table constraints: NOT NULL is checked before CHECK constraints.
  if (patch.privacy_setting === null) {
    raise(SqlState.notNull, 'null value in column "privacy_setting" of relation "profiles" violates not-null constraint')
  }
  if (patch.full_name !== undefined) assertNameLength(next.full_name)
  if (next.grade !== null && ![9, 10, 11, 12].includes(next.grade)) {
    raise(SqlState.check, 'new row violates check constraint', { details: 'profiles_grade_check' })
  }

  next.updated_at = ctx.now
  ctx.db.run(
    `UPDATE profiles SET full_name = ?, normalized_name = ?, grade = ?, privacy_setting = ?, onboarding_completed = ?,
       students_visited_at = ?, last_login_at = ?, last_active_at = ?, updated_at = ?
     WHERE id = ?`,
    next.full_name, next.normalized_name, next.grade, next.privacy_setting, next.onboarding_completed,
    next.students_visited_at, next.last_login_at, next.last_active_at, next.updated_at, id,
  )

  // profiles_capture_events
  const actorId = ctx.userId ?? id
  if (old.full_name !== next.full_name) {
    writeEventLog(ctx, {
      category: 'audit', name: 'profile_name_changed', actorId, subjectId: id, targetType: 'user', targetId: id,
      result: 'succeeded', metadata: { old_value: old.full_name, new_value: next.full_name },
    })
  }
  if (old.privacy_setting !== next.privacy_setting) {
    writeEventLog(ctx, {
      category: 'audit', name: 'schedule_privacy_changed', actorId, subjectId: id, targetType: 'user', targetId: id,
      result: 'succeeded', metadata: { old_value: old.privacy_setting, new_value: next.privacy_setting },
    })
  }
  return next
}

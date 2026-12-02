import type { Ctx } from '../../core/context'
import { raise, SqlState } from '../../core/errors'
import { isActiveUser, requireActiveUser } from '../../core/guards'
import { bool } from '../../core/values'
import { Roles, type RpcModule } from '../../rpc/registry'
import { hasActiveEnrollment } from '../access/visibility'
import { getShareLinkByOwner, insertShareLink, updateShareLink } from '../../tables/scheduleShareLinks'

/**
 * Sharing: the signed-in student's public share link, the anonymous share
 * page data, and the share-button counter.
 */

// ------------------------------------------------------------ own share link

/**
 * `public.get_or_create_schedule_share()`: returns the caller's share token,
 * creating the link on first use and re-enabling it otherwise. The original
 * upsert was `on conflict (owner_id) do update set enabled = true`, which
 * keeps the token and fires the update triggers even when nothing changed.
 */
export function getOrCreateScheduleShare(ctx: Ctx): string {
  const actorId = ctx.userId
  if (!isActiveUser(ctx, actorId)) raise(SqlState.forbidden, 'active_account_required')
  const ownerId = actorId as string
  if (!hasActiveEnrollment(ctx, ownerId)) raise(SqlState.notFound, 'schedule_required')
  const existing = getShareLinkByOwner(ctx, ownerId)
  if (!existing) return insertShareLink(ctx, ownerId).token
  return (updateShareLink(ctx, existing.id, { enabled: true }) ?? existing).token
}

/**
 * Turns the caller's share link off. The token stops working at once; asking
 * for the link again (`get_or_create_schedule_share`) turns it back on with
 * the same token.
 *
 * Port-only. The original had no function for this: an owner switched the
 * link off with `update schedule_share_links set enabled = false`, which the
 * `schedule_share_links_update_own` policy allowed for the owner's own row
 * while the account was active. As with that filtered update, an inactive
 * account or a missing link changes nothing and is not an error.
 */
export function revokeScheduleShare(ctx: Ctx): void {
  const actorId = ctx.userId
  if (!isActiveUser(ctx, actorId)) return
  const link = getShareLinkByOwner(ctx, actorId as string)
  if (link) updateShareLink(ctx, link.id, { enabled: false })
}

// ------------------------------------------------------------ public share page

export interface PublicScheduleRow {
  day_type: string
  period_number: number
  course_name: string
  teacher_last_name: string
  academic_term: string
}

export interface PublicScheduleShare {
  available: boolean
  owner_name: string | null
  schedule: PublicScheduleRow[]
}

/**
 * `public.get_public_schedule_share(p_token)`: the anonymous share page. Only
 * the owner's display name and the course/teacher/slot projection leave the
 * database. Every unavailable state (unknown token, disabled link, suspended
 * or deleted owner, no active enrollment) returns the same generic value.
 */
export function getPublicScheduleShare(ctx: Ctx, token: string | null): PublicScheduleShare {
  const unavailable: PublicScheduleShare = { available: false, owner_name: null, schedule: [] }
  if (token === null) return unavailable
  const owner = ctx.db.get<{ owner_id: string; full_name: string }>(
    `SELECT link.owner_id, profile.full_name
     FROM schedule_share_links link
     JOIN profiles profile ON profile.id = link.owner_id
     JOIN account_moderation moderation ON moderation.user_id = link.owner_id
     WHERE link.token = ?
       AND link.enabled = 1
       AND moderation.suspended_at IS NULL
       AND moderation.deleted_at IS NULL
       AND EXISTS (SELECT 1 FROM class_enrollments active_enrollment
                   WHERE active_enrollment.student_id = link.owner_id AND active_enrollment.active = 1)`,
    token,
  )
  if (!owner) return unavailable
  // day_type and academic_term sort alphabetically in the same order as their Postgres enums.
  const schedule = ctx.db.all<PublicScheduleRow>(
    `SELECT enrollment_slot.day_type, enrollment_slot.period_number, course_name.name AS course_name,
            class_record.teacher_last_name, enrollment.academic_term
     FROM class_enrollments enrollment
     JOIN classes class_record ON class_record.id = enrollment.class_id AND class_record.status = 'active'
     JOIN course_names course_name ON course_name.id = class_record.course_name_id
     JOIN class_enrollment_meeting_slots enrollment_slot ON enrollment_slot.enrollment_id = enrollment.id
     WHERE enrollment.student_id = ? AND enrollment.active = 1
     ORDER BY enrollment_slot.day_type, enrollment_slot.period_number, enrollment.academic_term, course_name.name`,
    owner.owner_id,
  )
  return {
    available: true,
    owner_name: owner.full_name,
    schedule: schedule.map((row) => ({
      day_type: row.day_type,
      period_number: row.period_number,
      course_name: row.course_name,
      teacher_last_name: row.teacher_last_name,
      academic_term: row.academic_term,
    })),
  }
}

// ------------------------------------------------------------ counters and flags

/** `private.record_share_button_pressed()`: counts share-button presses per account. */
export function recordShareButtonPressed(ctx: Ctx): void {
  const actorId = requireActiveUser(ctx)
  ctx.db.run(
    `INSERT INTO user_activity_metrics (user_id, share_button_press_count, updated_at) VALUES (?, 1, ?)
     ON CONFLICT (user_id) DO UPDATE SET share_button_press_count = share_button_press_count + 1, updated_at = ?`,
    actorId, ctx.now, ctx.now,
  )
}

/** `public.get_why_scheduleshare_enabled()`: whether the public "Why ScheduleShare" page is published. */
export function getWhyScheduleShareEnabled(ctx: Ctx): boolean {
  const value = ctx.db.value<number>('SELECT why_scheduleshare_enabled FROM club_prompt_settings WHERE singleton = 1')
  return bool(value) === true
}

// ------------------------------------------------------------ registry

export const rpcs: RpcModule = {
  get_or_create_schedule_share: {
    roles: Roles.user,
    handler: (ctx) => getOrCreateScheduleShare(ctx),
  },
  revoke_schedule_share: {
    roles: Roles.user,
    handler: (ctx) => {
      revokeScheduleShare(ctx)
      return null
    },
  },
  // Called by signed-out visitors and by the share-page Worker with the publishable key.
  get_public_schedule_share: {
    roles: Roles.anonOrUser,
    handler: (ctx, args) => getPublicScheduleShare(ctx, args.uuid('p_token')),
  },
  record_share_button_pressed: {
    roles: Roles.user,
    handler: (ctx) => recordShareButtonPressed(ctx),
  },
  get_why_scheduleshare_enabled: {
    roles: Roles.anonOrUser,
    handler: (ctx) => getWhyScheduleShareEnabled(ctx),
  },
}

export const internalRpcs: RpcModule = {}

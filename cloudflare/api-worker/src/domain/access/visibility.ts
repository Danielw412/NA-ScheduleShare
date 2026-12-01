import type { Ctx } from '../../core/context'
import { isActiveUser, isAdmin } from '../../core/guards'
import type { PrivacySetting } from '../../tables/profiles'

/**
 * Who may see whose schedule. These predicates are the single source of the
 * visibility rules; every function that returns another student's schedule,
 * name, or roster membership asks them.
 */

/** Why `viewer` may see `owner`'s full schedule, or `private` when they may not. */
export type AccessReason = 'private' | 'self' | 'admin' | 'everyone_allowed' | 'shared_class' | 'approved'

interface ReasonFacts {
  viewerActive(): boolean
  viewerAdmin(): boolean
  ownerActive(): boolean
  ownerPrivacy(): PrivacySetting | undefined
  sharesClass(): boolean
  hasGrant(): boolean
}

/** The decision order of `private.schedule_access_reason`; facts are looked up lazily, in the same order. */
function decideReason(viewerId: string | null, ownerId: string | null, facts: ReasonFacts): AccessReason {
  if (viewerId === null || ownerId === null) return 'private'
  if (!facts.viewerActive()) return 'private'
  if (viewerId === ownerId) return 'self'
  if (facts.viewerAdmin()) return 'admin'
  if (!facts.ownerActive()) return 'private'
  const privacy = facts.ownerPrivacy()
  if (privacy === 'school') return 'everyone_allowed'
  if (privacy === 'classmates' && facts.sharesClass()) return 'shared_class'
  if (facts.hasGrant()) return 'approved'
  return 'private'
}

/** `private.terms_overlap`: a full-year term overlaps everything, otherwise the terms must match. */
export function termsOverlap(left: string | null, right: string | null): boolean {
  return left === 'full_year' || right === 'full_year' || (left !== null && left === right)
}

/**
 * `private.enrollments_share_class_meeting(left, right)` as a SQL condition on
 * two aliases of `class_enrollments` rows. Every original caller used it inside
 * a join whose other conditions already required both enrollments to be
 * active and of the same class; the condition adds the rest: always true
 * unless the course has flexible attendance, in which case the terms must
 * overlap (`private.terms_overlap`) and the two students must share a day and
 * period.
 */
export function sharedMeetingCondition(left: string, right: string): string {
  return `EXISTS (
    SELECT 1 FROM classes share_class
    JOIN course_names share_course ON share_course.id = share_class.course_name_id
    WHERE share_class.id = ${left}.class_id
      AND (
        share_course.term_policy <> 'flexible_attendance'
        OR (
          (${left}.academic_term = 'full_year' OR ${right}.academic_term = 'full_year' OR ${left}.academic_term = ${right}.academic_term)
          AND EXISTS (
            SELECT 1 FROM class_enrollment_meeting_slots left_slot
            JOIN class_enrollment_meeting_slots right_slot
              ON right_slot.enrollment_id = ${right}.id
             AND right_slot.day_type = left_slot.day_type
             AND right_slot.period_number = left_slot.period_number
            WHERE left_slot.enrollment_id = ${left}.id
          )
        )
      )
  )`
}

/** `private.shares_active_class(viewer_id, owner_id)`: both are actively enrolled in a class meeting they attend together. */
export function sharesActiveClass(ctx: Ctx, viewerId: string | null, ownerId: string | null): boolean {
  if (viewerId === null || ownerId === null) return false
  return ctx.db.get(
    `SELECT 1 FROM class_enrollments viewer_enrollment
     JOIN class_enrollments owner_enrollment
       ON owner_enrollment.class_id = viewer_enrollment.class_id AND owner_enrollment.student_id = ? AND owner_enrollment.active = 1
     WHERE viewer_enrollment.student_id = ? AND viewer_enrollment.active = 1
       AND ${sharedMeetingCondition('viewer_enrollment', 'owner_enrollment')}
     LIMIT 1`,
    ownerId, viewerId,
  ) !== undefined
}

function privacyOf(ctx: Ctx, userId: string): PrivacySetting | undefined {
  return ctx.db.value<PrivacySetting>('SELECT privacy_setting FROM profiles WHERE id = ?', userId)
}

function hasActiveGrant(ctx: Ctx, ownerId: string, viewerId: string): boolean {
  return ctx.db.get(
    'SELECT 1 FROM schedule_access_grants WHERE owner_id = ? AND viewer_id = ? AND revoked_at IS NULL',
    ownerId, viewerId,
  ) !== undefined
}

/** `private.schedule_access_reason(viewer_id, owner_id)`. */
export function scheduleAccessReason(ctx: Ctx, viewerId: string | null, ownerId: string | null): AccessReason {
  return decideReason(viewerId, ownerId, {
    viewerActive: () => isActiveUser(ctx, viewerId),
    viewerAdmin: () => isAdmin(ctx, viewerId),
    ownerActive: () => isActiveUser(ctx, ownerId),
    ownerPrivacy: () => privacyOf(ctx, ownerId as string),
    sharesClass: () => sharesActiveClass(ctx, viewerId, ownerId),
    hasGrant: () => hasActiveGrant(ctx, ownerId as string, viewerId as string),
  })
}

/** `private.can_view_roster_member(viewer_id, member_id)`. */
export function canViewRosterMember(ctx: Ctx, viewerId: string | null, memberId: string | null): boolean {
  return scheduleAccessReason(ctx, viewerId, memberId) !== 'private'
}

/** `private.can_view_full_schedule(viewer_id, owner_id)`: the same rule as roster visibility. */
export function canViewFullSchedule(ctx: Ctx, viewerId: string | null, ownerId: string | null): boolean {
  return canViewRosterMember(ctx, viewerId, ownerId)
}

/**
 * `schedule_access_reason` between one actor and many other students,
 * answered from a single snapshot of the facts instead of several queries per
 * student. Used by the directory searches, which evaluate every profile.
 */
export interface VisibilityIndex {
  /** `schedule_access_reason(actor, other)`: may the actor see the other student's schedule? */
  reasonTo(otherId: string): AccessReason
  /** `schedule_access_reason(other, actor)`: may the other student see the actor's schedule? */
  reasonFrom(otherId: string): AccessReason
  /** `private.is_active_user(other)`. */
  isActive(otherId: string): boolean
}

export function createVisibilityIndex(ctx: Ctx, actorId: string): VisibilityIndex {
  const active = new Set(ctx.db.all<{ id: string }>(
    `SELECT p.id FROM profiles p JOIN account_moderation m ON m.user_id = p.id
     WHERE m.suspended_at IS NULL AND m.deleted_at IS NULL`,
  ).map((row) => row.id))
  const admins = new Set(ctx.db.all<{ user_id: string }>(
    `SELECT r.user_id FROM user_roles r JOIN auth_users u ON u.id = r.user_id
     WHERE r.role = 'administrator' AND u.email_verified_at IS NOT NULL`)
    .map((row) => row.user_id).filter((id) => active.has(id)))
  const privacy = new Map(ctx.db.all<{ id: string; privacy_setting: PrivacySetting }>('SELECT id, privacy_setting FROM profiles')
    .map((row) => [row.id, row.privacy_setting]))
  // shares_active_class is symmetric: both directions use the same set.
  const sharing = new Set(ctx.db.all<{ student_id: string }>(
    `SELECT DISTINCT other_enrollment.student_id FROM class_enrollments actor_enrollment
     JOIN class_enrollments other_enrollment
       ON other_enrollment.class_id = actor_enrollment.class_id AND other_enrollment.active = 1
     WHERE actor_enrollment.student_id = ? AND actor_enrollment.active = 1
       AND ${sharedMeetingCondition('actor_enrollment', 'other_enrollment')}`,
    actorId,
  ).map((row) => row.student_id))
  const grantedToActor = new Set(ctx.db.all<{ owner_id: string }>(
    'SELECT owner_id FROM schedule_access_grants WHERE viewer_id = ? AND revoked_at IS NULL', actorId,
  ).map((row) => row.owner_id))
  const grantedByActor = new Set(ctx.db.all<{ viewer_id: string }>(
    'SELECT viewer_id FROM schedule_access_grants WHERE owner_id = ? AND revoked_at IS NULL', actorId,
  ).map((row) => row.viewer_id))

  return {
    reasonTo: (otherId) => decideReason(actorId, otherId, {
      viewerActive: () => active.has(actorId),
      viewerAdmin: () => admins.has(actorId),
      ownerActive: () => active.has(otherId),
      ownerPrivacy: () => privacy.get(otherId),
      sharesClass: () => sharing.has(otherId),
      hasGrant: () => grantedToActor.has(otherId),
    }),
    reasonFrom: (otherId) => decideReason(otherId, actorId, {
      viewerActive: () => active.has(otherId),
      viewerAdmin: () => admins.has(otherId),
      ownerActive: () => active.has(actorId),
      ownerPrivacy: () => privacy.get(actorId),
      sharesClass: () => sharing.has(otherId),
      hasGrant: () => grantedByActor.has(otherId),
    }),
    isActive: (otherId) => active.has(otherId),
  }
}

/** `private.has_active_enrollment(check_user_id)`. */
export function hasActiveEnrollment(ctx: Ctx, userId: string): boolean {
  return ctx.db.get('SELECT 1 FROM class_enrollments WHERE student_id = ? AND active = 1', userId) !== undefined
}

/** `private.is_enrolled_in_class(check_user_id, check_class_id)`. */
export function isEnrolledInClass(ctx: Ctx, userId: string, classId: string): boolean {
  return ctx.db.get('SELECT 1 FROM class_enrollments WHERE student_id = ? AND class_id = ? AND active = 1', userId, classId) !== undefined
}

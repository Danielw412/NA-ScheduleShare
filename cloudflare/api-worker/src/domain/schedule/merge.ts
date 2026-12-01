import type { Ctx } from '../../core/context'
import { raise, SqlState } from '../../core/errors'
import { writeAudit } from '../../core/eventLog'
import { bool } from '../../core/values'
import { insertEnrollmentMeetingSlots, listEnrollmentMeetingSlots } from '../../tables/classEnrollmentMeetingSlots'
import { deleteEnrollment, getEnrollmentForStudentClass, updateEnrollment, type EnrollmentRow } from '../../tables/classEnrollments'
import { deleteClass, getClass, type ClassRow } from '../../tables/classes'
import { insertScheduleChangeHistory } from '../../tables/scheduleChangeHistory'
import { classSlotsJson, meetingPeriodsEqual, meetingSlotsEqual } from './slots'
import type { AcademicTerm, CourseTermPolicy } from './types'

/**
 * Folding duplicate sections into one. These were internal Postgres helpers
 * (no API role could execute them); the administrator functions of the admin
 * and catalog domains call them after their own authorization checks.
 */

/** `to_jsonb(class_row)`: every column, in table order. */
function classJson(row: ClassRow | undefined): Record<string, unknown> | null {
  if (!row) return null
  return {
    id: row.id,
    teacher_last_name: row.teacher_last_name,
    normalized_teacher_last_name: row.normalized_teacher_last_name,
    default_academic_term: row.default_academic_term,
    is_double_period: bool(row.is_double_period),
    status: row.status,
    created_by: row.created_by,
    created_at: row.created_at,
    updated_at: row.updated_at,
    course_name_id: row.course_name_id,
  }
}

/** The merged enrollment's term: kept when both agree, otherwise the full year. */
function mergedTerm(canonical: AcademicTerm, duplicate: AcademicTerm): AcademicTerm {
  return canonical === duplicate ? canonical : 'full_year'
}

/**
 * `private.merge_class_records(canonical_class_id, duplicate_class_id, actor_id, reason)`:
 * moves every enrollment of the duplicate section into the canonical one
 * (combining with a student's existing canonical enrollment: active if
 * either was, the full year when the terms differ, the union of their own
 * slots), points reports at the canonical section, deletes the duplicate,
 * and audits `class_merged`. Each active moved enrollment gets an
 * `admin_schedule_change` history row. Both sections must be active.
 */
export function mergeClassRecords(ctx: Ctx, canonicalClassId: string | null, duplicateClassId: string | null, actorId: string | null, reason: string | null): void {
  if (canonicalClassId !== null && canonicalClassId === duplicateClassId) raise(SqlState.check, 'merge_requires_two_classes')
  const canonical = canonicalClassId === null ? undefined : getClass(ctx, canonicalClassId)
  const duplicate = duplicateClassId === null ? undefined : getClass(ctx, duplicateClassId)
  if (!canonical || !duplicate) raise(SqlState.notFound, 'class_not_found')
  if (canonical.status !== 'active') raise(SqlState.check, 'canonical_class_must_be_active')
  if (duplicate.status !== 'active') raise(SqlState.check, 'duplicate_class_must_be_active')

  const beforeData = {
    canonical: classJson(canonical),
    duplicate: classJson(duplicate),
    duplicate_enrollment_count: ctx.db.value<number>('SELECT count(*) FROM class_enrollments WHERE class_id = ?', duplicate.id) ?? 0,
    duplicate_report_count: ctx.db.value<number>('SELECT count(*) FROM reports WHERE reported_class_id = ?', duplicate.id) ?? 0,
  }

  const duplicateEnrollments = ctx.db.all<EnrollmentRow>(
    'SELECT * FROM class_enrollments WHERE class_id = ? ORDER BY created_at, id',
    duplicate.id,
  )
  for (const enrollment of duplicateEnrollments.filter((row) => row.active === 1)) {
    insertScheduleChangeHistory(ctx, {
      student_id: enrollment.student_id,
      action: 'admin_schedule_change',
      previous_value: { class_id: duplicate.id, enrollment_id: enrollment.id, academic_term: enrollment.academic_term },
      new_value: { class_id: canonical.id, merge_from: duplicate.id, academic_term: enrollment.academic_term },
      changed_by: actorId,
    })
  }

  for (const enrollment of duplicateEnrollments) {
    const existing = getEnrollmentForStudentClass(ctx, enrollment.student_id, canonical.id)
    if (!existing) {
      updateEnrollment(ctx, enrollment.id, { class_id: canonical.id, updated_at: ctx.now })
      continue
    }
    updateEnrollment(ctx, existing.id, {
      active: existing.active === 1 || enrollment.active === 1,
      academic_term: mergedTerm(existing.academic_term, enrollment.academic_term),
      updated_at: ctx.now,
    })
    const ownSlots = listEnrollmentMeetingSlots(ctx, enrollment.id).map((slot) => ({ day_type: slot.day_type, period_number: slot.period_number }))
    insertEnrollmentMeetingSlots(ctx, existing.id, ownSlots, { onConflictDoNothing: true })
    deleteEnrollment(ctx, enrollment.id)
  }

  // A class-only report must keep a valid target, so it follows the canonical section (`reports` had no triggers).
  ctx.db.run('UPDATE reports SET reported_class_id = ? WHERE reported_class_id = ?', canonical.id, duplicate.id)
  deleteClass(ctx, duplicate.id)

  writeAudit(ctx, {
    actorId,
    action: 'class_merged',
    targetType: 'class',
    targetId: canonical.id,
    before: beforeData,
    after: { canonical_class_id: canonical.id, duplicate_class_id: duplicate.id, duplicate_deleted: true },
    reason,
  })
}

interface CoalesceCandidate {
  id: string
  created_at: string
  normalized_teacher_last_name: string
  default_academic_term: AcademicTerm
}

/**
 * `private.coalesce_duplicate_classes_for_course(course_name_id, actor_id, reason)`:
 * merges every active section of a course into the oldest earlier section
 * with the same teacher and the same pattern (same periods for flexible
 * attendance; same term and slots otherwise). Returns the number merged;
 * 0 for an unknown course.
 */
export function coalesceDuplicateClassesForCourse(ctx: Ctx, courseNameId: string | null, actorId: string | null, reason: string | null): number {
  const policy = courseNameId === null ? undefined : ctx.db.value<CourseTermPolicy>('SELECT term_policy FROM course_names WHERE id = ?', courseNameId)
  if (policy === undefined) return 0

  const candidates = ctx.db.all<CoalesceCandidate>(
    `SELECT id, created_at, normalized_teacher_last_name, default_academic_term FROM classes
     WHERE course_name_id = ? AND status = 'active' ORDER BY created_at, id`,
    courseNameId,
  )
  let mergedCount = 0
  for (const candidate of candidates) {
    if (ctx.db.get(`SELECT 1 FROM classes WHERE id = ? AND status = 'active'`, candidate.id) === undefined) continue
    const earlier = ctx.db.all<{ id: string; default_academic_term: AcademicTerm }>(
      `SELECT id, default_academic_term FROM classes
       WHERE course_name_id = ? AND status = 'active' AND id <> ? AND normalized_teacher_last_name = ?
         AND (created_at < ? OR (created_at = ? AND id < ?))
       ORDER BY created_at, id`,
      courseNameId, candidate.id, candidate.normalized_teacher_last_name, candidate.created_at, candidate.created_at, candidate.id,
    )
    const candidateSlots = classSlotsJson(ctx, candidate.id)
    const canonical = earlier.find((existing) => policy === 'flexible_attendance'
      ? meetingPeriodsEqual(classSlotsJson(ctx, existing.id), candidateSlots)
      : existing.default_academic_term === candidate.default_academic_term && meetingSlotsEqual(classSlotsJson(ctx, existing.id), candidateSlots))
    if (canonical) {
      mergeClassRecords(ctx, canonical.id, candidate.id, actorId, reason)
      mergedCount += 1
    }
  }
  return mergedCount
}

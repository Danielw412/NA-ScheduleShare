import type { Ctx } from '../core/context'
import { ApiError, raise, SqlState } from '../core/errors'
import { writeEventLog } from '../core/eventLog'
import { queueEnrollmentScheduleValidation } from '../domain/schedule/conflicts'
import { classSlotsJson, enrollmentSlotsJson } from '../domain/schedule/slots'
import { assertEnrollmentTermAllowed } from '../domain/schedule/terms'
import { ACADEMIC_TERMS, type AcademicTerm, type CourseTermPolicy } from '../domain/schedule/types'
import { insertEnrollmentMeetingSlots } from './classEnrollmentMeetingSlots'

/**
 * Write helpers for `class_enrollments`, a student's membership in a shared
 * section for one academic term. Every insert, update and delete of this
 * table goes through here, because this is where the original triggers live:
 *
 *  - `class_enrollments_enforce_term_rules` (BEFORE INSERT OR UPDATE OF class_id, academic_term)
 *    → `enforce_enrollment_term_rules` (`assert_enrollment_term_allowed`)
 *  - `enrollments_set_updated_at` (BEFORE UPDATE) → `set_updated_at`
 *  - `class_enrollments_capture_event` (AFTER INSERT OR UPDATE OR DELETE) → `capture_enrollment_event`
 *  - `class_enrollments_copy_default_slots` (AFTER INSERT OR UPDATE OF class_id) → `copy_default_slots_to_enrollment`
 *  - `validate_enrollment_schedule_after_enrollment` (deferred constraint trigger, AFTER INSERT OR
 *    UPDATE OF class_id, academic_term, active) → `validate_enrollment_schedule`
 *
 * AFTER triggers ran in name order, so the activity log row is written before
 * the default slots are copied: a join is logged with the class's default
 * slots. Deleting an enrollment first cascades its slots (the foreign-key
 * action sorted before the capture trigger), so a removal by delete is logged
 * with the class's default slots too.
 *
 * In `updateEnrollment`, a key present in the patch is a column in the
 * statement's SET list and decides which `UPDATE OF` triggers fire.
 */

export interface EnrollmentRow {
  id: string
  student_id: string
  class_id: string
  academic_term: AcademicTerm
  /** 0 or 1. */
  active: number
  created_at: string
  updated_at: string
}

export interface EnrollmentInsert {
  id?: string
  student_id: string
  class_id: string | null
  academic_term?: AcademicTerm | null
  active?: boolean
}

/** The columns an UPDATE may set. A key that is present is in the SET list. */
export interface EnrollmentPatch {
  class_id?: string
  academic_term?: AcademicTerm | null
  active?: boolean
  /** Accepted to mirror statements that set it; `set_updated_at` always stamps `ctx.now`. */
  updated_at?: string
}

export function getEnrollment(ctx: Ctx, id: string): EnrollmentRow | undefined {
  return ctx.db.get<EnrollmentRow>('SELECT * FROM class_enrollments WHERE id = ?', id)
}

export function getEnrollmentForStudentClass(ctx: Ctx, studentId: string, classId: string): EnrollmentRow | undefined {
  return ctx.db.get<EnrollmentRow>('SELECT * FROM class_enrollments WHERE student_id = ? AND class_id = ?', studentId, classId)
}

function assertEnrollmentConstraints(row: { academic_term: AcademicTerm | null; class_id: string | null }): asserts row is { academic_term: AcademicTerm; class_id: string } {
  if (row.class_id === null) raise(SqlState.notNull, 'null value in column "class_id" of relation "class_enrollments" violates not-null constraint')
  if (row.academic_term === null) {
    raise(SqlState.notNull, 'null value in column "academic_term" of relation "class_enrollments" violates not-null constraint')
  }
  if (!(ACADEMIC_TERMS as readonly string[]).includes(row.academic_term)) {
    raise(SqlState.invalidText, `invalid input value for enum public.academic_term: "${row.academic_term}"`)
  }
}

interface EnrollmentEventClass {
  class_id: string
  course_name_id: string
  course_name: string
  course_term_policy: CourseTermPolicy
  teacher_last_name: string
  class_default_academic_term: AcademicTerm
}

/**
 * `capture_enrollment_event`: logs `user_joined_class` when an enrollment
 * becomes active and `user_left_class` (the student acted) or
 * `user_removed_from_class` (anyone else) when an active one is deactivated
 * or deleted. The metadata snapshots the class and the meeting slots as they
 * are when this runs: the enrollment's own slots, or the class's defaults
 * when it has none; only `enrollment_id` when the class is gone.
 */
export function captureEnrollmentEvent(ctx: Ctx, operation: 'INSERT' | 'UPDATE' | 'DELETE', oldRow: EnrollmentRow | null, newRow: EnrollmentRow | null): void {
  const actorId = ctx.userId
  const enrollment = (operation === 'DELETE' ? oldRow : newRow) as EnrollmentRow
  let eventName: string
  if (operation === 'INSERT' && newRow?.active === 1) eventName = 'user_joined_class'
  else if (operation === 'DELETE' && oldRow?.active === 1) eventName = actorId === oldRow.student_id ? 'user_left_class' : 'user_removed_from_class'
  else if (operation === 'UPDATE' && oldRow?.active === 1 && newRow?.active === 0) eventName = actorId === newRow.student_id ? 'user_left_class' : 'user_removed_from_class'
  else if (operation === 'UPDATE' && oldRow?.active === 0 && newRow?.active === 1) eventName = 'user_joined_class'
  else return

  const classRecord = ctx.db.get<EnrollmentEventClass>(
    `SELECT class_record.id AS class_id, course_name.id AS course_name_id, course_name.name AS course_name,
            course_name.term_policy AS course_term_policy, class_record.teacher_last_name,
            class_record.default_academic_term AS class_default_academic_term
     FROM classes class_record JOIN course_names course_name ON course_name.id = class_record.course_name_id
     WHERE class_record.id = ?`,
    enrollment.class_id,
  )
  let metadata: Record<string, unknown> = {}
  if (classRecord) {
    const ownSlots = enrollmentSlotsJson(ctx, enrollment.id)
    metadata = {
      ...classRecord,
      enrollment_academic_term: enrollment.academic_term,
      meeting_slots: ownSlots.length > 0 ? ownSlots : classSlotsJson(ctx, enrollment.class_id),
    }
  }
  metadata.enrollment_id = enrollment.id
  writeEventLog(ctx, {
    category: 'audit', name: eventName, actorId, subjectId: enrollment.student_id,
    targetType: 'class', targetId: enrollment.class_id, result: 'succeeded', metadata,
  })
}

/** `copy_default_slots_to_enrollment`: an enrollment without slots of its own gets the class's default slots. */
function copyDefaultSlotsToEnrollment(ctx: Ctx, row: EnrollmentRow): void {
  if (ctx.db.get('SELECT 1 FROM class_enrollment_meeting_slots WHERE enrollment_id = ?', row.id)) return
  insertEnrollmentMeetingSlots(ctx, row.id, classSlotsJson(ctx, row.class_id), { onConflictDoNothing: true })
}

export interface EnrollmentUpsertResult {
  row: EnrollmentRow
  /** False when the (student, class) row already existed and the conflict update ran instead. */
  inserted: boolean
}

export interface EnrollmentInsertOptions {
  /**
   * `ON CONFLICT (student_id, class_id) DO UPDATE SET ...`. Receives the
   * existing row and the proposed row (`excluded`) and returns the SET list.
   * Without it a duplicate raises 23505.
   */
  onConflictStudentClass?: (existing: EnrollmentRow, excluded: EnrollmentRow) => EnrollmentPatch
}

/**
 * Inserts an enrollment (active by default). The term rule runs first, then
 * either the row is inserted (logging a join, copying the class's default
 * slots, queueing schedule validation) or, with `onConflictStudentClass`, the
 * existing row for the same student and class is updated.
 */
export function insertEnrollment(ctx: Ctx, input: EnrollmentInsert, options: EnrollmentInsertOptions = {}): EnrollmentUpsertResult {
  const term = input.academic_term === undefined ? 'full_year' : input.academic_term
  // class_enrollments_enforce_term_rules (BEFORE INSERT)
  assertEnrollmentTermAllowed(ctx, input.class_id, term)
  const proposed = { class_id: input.class_id, academic_term: term }
  assertEnrollmentConstraints(proposed)
  const row: EnrollmentRow = {
    id: input.id ?? ctx.newId(),
    student_id: input.student_id,
    class_id: proposed.class_id,
    academic_term: proposed.academic_term,
    active: input.active === false ? 0 : 1,
    created_at: ctx.now,
    updated_at: ctx.now,
  }
  const existing = getEnrollmentForStudentClass(ctx, row.student_id, row.class_id)
  if (existing) {
    if (!options.onConflictStudentClass) {
      throw new ApiError(SqlState.unique, 'duplicate key value violates unique constraint "class_enrollments_student_id_class_id_key"', {
        details: 'class_enrollments_student_id_class_id_key',
      })
    }
    const updated = updateEnrollment(ctx, existing.id, options.onConflictStudentClass(existing, row)) as EnrollmentRow
    return { row: updated, inserted: false }
  }
  ctx.db.run(
    `INSERT INTO class_enrollments (id, student_id, class_id, academic_term, active, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    row.id, row.student_id, row.class_id, row.academic_term, row.active, row.created_at, row.updated_at,
  )
  captureEnrollmentEvent(ctx, 'INSERT', null, row)
  copyDefaultSlotsToEnrollment(ctx, row)
  queueEnrollmentScheduleValidation(ctx, row.id)
  return { row, inserted: true }
}

/**
 * Updates one enrollment and returns the new row, or undefined when it does
 * not exist. Only keys present in `patch` are written.
 */
export function updateEnrollment(ctx: Ctx, id: string, patch: EnrollmentPatch): EnrollmentRow | undefined {
  const old = getEnrollment(ctx, id)
  if (!old) return undefined
  const next = {
    ...old,
    class_id: patch.class_id !== undefined ? patch.class_id : old.class_id,
    academic_term: 'academic_term' in patch ? patch.academic_term ?? null : old.academic_term,
    active: patch.active !== undefined ? (patch.active ? 1 : 0) : old.active,
  }
  // BEFORE triggers, in name order.
  if ('class_id' in patch || 'academic_term' in patch) assertEnrollmentTermAllowed(ctx, next.class_id, next.academic_term)
  assertEnrollmentConstraints(next)
  const row: EnrollmentRow = { ...next, academic_term: next.academic_term, updated_at: ctx.now }
  if (row.class_id !== old.class_id && getEnrollmentForStudentClass(ctx, row.student_id, row.class_id)) {
    throw new ApiError(SqlState.unique, 'duplicate key value violates unique constraint "class_enrollments_student_id_class_id_key"', {
      details: 'class_enrollments_student_id_class_id_key',
    })
  }
  ctx.db.run(
    'UPDATE class_enrollments SET class_id = ?, academic_term = ?, active = ?, updated_at = ? WHERE id = ?',
    row.class_id, row.academic_term, row.active, row.updated_at, id,
  )
  // AFTER triggers, in name order.
  captureEnrollmentEvent(ctx, 'UPDATE', old, row)
  if ('class_id' in patch) copyDefaultSlotsToEnrollment(ctx, row)
  if ('class_id' in patch || 'academic_term' in patch || 'active' in patch) queueEnrollmentScheduleValidation(ctx, id)
  return row
}

/**
 * Deletes one enrollment. Its slots cascade first, then the removal is
 * logged if it was active. Returns whether a row was deleted.
 */
export function deleteEnrollment(ctx: Ctx, id: string): boolean {
  const old = getEnrollment(ctx, id)
  if (!old) return false
  ctx.db.run('DELETE FROM class_enrollments WHERE id = ?', id)
  captureEnrollmentEvent(ctx, 'DELETE', old, null)
  return true
}

function enrollmentsWhere(ctx: Ctx, where: string, value: string): EnrollmentRow[] {
  return ctx.db.all<EnrollmentRow>(`SELECT * FROM class_enrollments WHERE ${where} ORDER BY created_at, id`, value)
}

/** `DELETE FROM class_enrollments WHERE class_id = ?`, row by row. Returns the number deleted. */
export function deleteEnrollmentsForClass(ctx: Ctx, classId: string): number {
  const rows = enrollmentsWhere(ctx, 'class_id = ?', classId)
  for (const row of rows) deleteEnrollment(ctx, row.id)
  return rows.length
}

/** `UPDATE class_enrollments SET active = false WHERE class_id = ? AND active`, row by row. Returns the number deactivated. */
export function deactivateActiveEnrollmentsForClass(ctx: Ctx, classId: string): number {
  const rows = enrollmentsWhere(ctx, 'active = 1 AND class_id = ?', classId)
  for (const row of rows) updateEnrollment(ctx, row.id, { active: false })
  return rows.length
}

/** `UPDATE class_enrollments SET active = false WHERE student_id = ? AND active`, row by row. Returns the number deactivated. */
export function deactivateActiveEnrollmentsForStudent(ctx: Ctx, studentId: string): number {
  const rows = enrollmentsWhere(ctx, 'active = 1 AND student_id = ?', studentId)
  for (const row of rows) updateEnrollment(ctx, row.id, { active: false })
  return rows.length
}

/**
 * Deletes a student's profile together with their enrollments, reproducing
 * the Postgres cascade. Call it instead of deleting the profile (or its auth
 * user) directly: `deleteProfile` must perform that delete.
 *
 * In Postgres the profile delete cascaded into `class_enrollments`, and
 * `capture_enrollment_event` fired for each active enrollment after the
 * profile was already gone (so the log row carries no name snapshot) and
 * after the enrollment's slots had cascaded (so it shows the class's default
 * slots). This helper deletes the enrollments, runs `deleteProfile`, then
 * writes those log rows. Returns the number of enrollments deleted.
 */
export function deleteEnrollmentsForStudent(ctx: Ctx, studentId: string, deleteProfile: () => void): number {
  const rows = enrollmentsWhere(ctx, 'student_id = ?', studentId)
  if (rows.length > 0) {
    ctx.db.run(`DELETE FROM class_enrollments WHERE id IN (SELECT value FROM json_each(?))`, JSON.stringify(rows.map((row) => row.id)))
  }
  deleteProfile()
  for (const row of rows) captureEnrollmentEvent(ctx, 'DELETE', row, null)
  return rows.length
}

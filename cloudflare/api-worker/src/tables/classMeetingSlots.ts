import type { Ctx } from '../core/context'
import { ApiError, raise, SqlState } from '../core/errors'
import { queueClassMeetingSlotsValidation } from '../domain/schedule/conflicts'
import { DAY_TYPES, type CourseTermPolicy, type DayType, type MeetingSlot } from '../domain/schedule/types'
import { deleteEnrollmentMeetingSlots, insertEnrollmentMeetingSlot } from './classEnrollmentMeetingSlots'

/**
 * Write helpers for `class_meeting_slots`, a shared section's default A/B
 * periods. Implements the table's triggers:
 *
 *  - `class_meeting_slots_sync_fixed_enrollments` (AFTER INSERT OR UPDATE OR DELETE)
 *    → `sync_class_slot_to_fixed_enrollments`: unless the course's term policy
 *    is `flexible_attendance` or `lunch`, a slot added to or removed from the
 *    class is added to or removed from every ACTIVE enrollment's own slots.
 *  - `validate_slots_after_slot_change` (deferred constraint trigger, AFTER INSERT OR
 *    UPDATE OR DELETE) → `validate_class_has_meeting_slots`: queued for the class.
 */

export interface ClassMeetingSlotRow {
  id: string
  class_id: string
  day_type: DayType
  period_number: number
  created_at: string
}

export interface ClassMeetingSlotPatch {
  class_id?: string
  day_type?: DayType
  period_number?: number
}

export function getClassMeetingSlot(ctx: Ctx, id: string): ClassMeetingSlotRow | undefined {
  return ctx.db.get<ClassMeetingSlotRow>('SELECT * FROM class_meeting_slots WHERE id = ?', id)
}

export function listClassMeetingSlots(ctx: Ctx, classId: string): ClassMeetingSlotRow[] {
  return ctx.db.all<ClassMeetingSlotRow>('SELECT * FROM class_meeting_slots WHERE class_id = ? ORDER BY day_type, period_number', classId)
}

function assertSlotConstraints(ctx: Ctx, row: ClassMeetingSlotRow, ignoreId: string | null): void {
  if (!(DAY_TYPES as readonly string[]).includes(row.day_type)) {
    raise(SqlState.invalidText, `invalid input value for enum public.day_type: "${row.day_type}"`)
  }
  if (!(row.period_number >= 1 && row.period_number <= 9)) {
    raise(SqlState.check, 'new row violates check constraint', { details: 'class_meeting_slots_period_number_check' })
  }
  const duplicate = ctx.db.value<string>(
    'SELECT id FROM class_meeting_slots WHERE class_id = ? AND day_type = ? AND period_number = ?',
    row.class_id, row.day_type, row.period_number,
  )
  if (duplicate !== undefined && duplicate !== ignoreId) {
    throw new ApiError(SqlState.unique, 'duplicate key value violates unique constraint "class_meeting_slots_class_id_day_type_period_number_key"', {
      details: 'class_meeting_slots_class_id_day_type_period_number_key',
    })
  }
}

/** The policies whose students keep their own pattern, so class slot changes are not mirrored. */
function keepsOwnPattern(ctx: Ctx, classId: string): boolean {
  const policy = ctx.db.value<CourseTermPolicy>(
    `SELECT course_name.term_policy FROM classes class_record
     JOIN course_names course_name ON course_name.id = class_record.course_name_id WHERE class_record.id = ?`,
    classId,
  )
  return policy === 'flexible_attendance' || policy === 'lunch'
}

function activeEnrollmentIds(ctx: Ctx, classId: string): string[] {
  return ctx.db.all<{ id: string }>('SELECT id FROM class_enrollments WHERE class_id = ? AND active = 1 ORDER BY created_at, id', classId)
    .map((row) => row.id)
}

/** `sync_class_slot_to_fixed_enrollments`, for one removed and/or one added slot. */
function syncClassSlotToFixedEnrollments(ctx: Ctx, policyClassId: string, removed: ClassMeetingSlotRow | null, added: ClassMeetingSlotRow | null): void {
  if (keepsOwnPattern(ctx, policyClassId)) return
  if (removed) {
    for (const enrollmentId of activeEnrollmentIds(ctx, removed.class_id)) {
      deleteEnrollmentMeetingSlots(ctx, enrollmentId, { day_type: removed.day_type, period_number: removed.period_number })
    }
  }
  if (added) {
    for (const enrollmentId of activeEnrollmentIds(ctx, added.class_id)) {
      insertEnrollmentMeetingSlot(ctx, enrollmentId, { day_type: added.day_type, period_number: added.period_number }, { onConflictDoNothing: true })
    }
  }
}

/** Inserts one default slot for a class and returns the row. */
export function insertClassMeetingSlot(ctx: Ctx, classId: string, slot: MeetingSlot): ClassMeetingSlotRow {
  const row: ClassMeetingSlotRow = { id: ctx.newId(), class_id: classId, day_type: slot.day_type, period_number: slot.period_number, created_at: ctx.now }
  assertSlotConstraints(ctx, row, null)
  ctx.db.run(
    'INSERT INTO class_meeting_slots (id, class_id, day_type, period_number, created_at) VALUES (?, ?, ?, ?, ?)',
    row.id, row.class_id, row.day_type, row.period_number, row.created_at,
  )
  syncClassSlotToFixedEnrollments(ctx, classId, null, row)
  queueClassMeetingSlotsValidation(ctx, classId)
  return row
}

/** `INSERT INTO class_meeting_slots ... SELECT` for several slots, in order. */
export function insertClassMeetingSlots(ctx: Ctx, classId: string, slots: MeetingSlot[]): ClassMeetingSlotRow[] {
  return slots.map((slot) => insertClassMeetingSlot(ctx, classId, slot))
}

/** Updates one slot (fires the sync as a removal of the old slot and an addition of the new one). */
export function updateClassMeetingSlot(ctx: Ctx, id: string, patch: ClassMeetingSlotPatch): ClassMeetingSlotRow | undefined {
  const old = getClassMeetingSlot(ctx, id)
  if (!old) return undefined
  const next: ClassMeetingSlotRow = { ...old, ...patch }
  assertSlotConstraints(ctx, next, id)
  ctx.db.run('UPDATE class_meeting_slots SET class_id = ?, day_type = ?, period_number = ? WHERE id = ?', next.class_id, next.day_type, next.period_number, id)
  syncClassSlotToFixedEnrollments(ctx, next.class_id, old, next)
  queueClassMeetingSlotsValidation(ctx, old.class_id)
  queueClassMeetingSlotsValidation(ctx, next.class_id)
  return next
}

/** Deletes one slot. Returns whether a row was deleted. */
export function deleteClassMeetingSlot(ctx: Ctx, id: string): boolean {
  const old = getClassMeetingSlot(ctx, id)
  if (!old) return false
  ctx.db.run('DELETE FROM class_meeting_slots WHERE id = ?', id)
  syncClassSlotToFixedEnrollments(ctx, old.class_id, old, null)
  queueClassMeetingSlotsValidation(ctx, old.class_id)
  return true
}

/** `DELETE FROM class_meeting_slots WHERE class_id = ?`, row by row. Returns the number deleted. */
export function deleteClassMeetingSlotsForClass(ctx: Ctx, classId: string): number {
  const rows = ctx.db.all<{ id: string }>('SELECT id FROM class_meeting_slots WHERE class_id = ? ORDER BY created_at, id', classId)
  for (const row of rows) deleteClassMeetingSlot(ctx, row.id)
  return rows.length
}

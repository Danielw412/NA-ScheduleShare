import type { Ctx } from '../core/context'
import { ApiError, raise, SqlState } from '../core/errors'
import { queueEnrollmentScheduleValidation } from '../domain/schedule/conflicts'
import { DAY_TYPES, type DayType, type MeetingSlot } from '../domain/schedule/types'

/**
 * Write helpers for `class_enrollment_meeting_slots`, a student's own
 * attendance pattern for one enrollment. Implements the table's one trigger:
 *
 *  - `validate_enrollment_schedule_after_slot` (deferred constraint trigger,
 *    AFTER INSERT OR UPDATE OR DELETE) → `validate_enrollment_schedule`: every
 *    insert and delete queues validation of the enrollment's final schedule
 *    at commit (`queueEnrollmentScheduleValidation`).
 */

export interface EnrollmentMeetingSlotRow {
  id: string
  enrollment_id: string
  day_type: DayType
  period_number: number
  created_at: string
}

function assertSlotConstraints(slot: MeetingSlot): void {
  if (!(DAY_TYPES as readonly string[]).includes(slot.day_type)) {
    raise(SqlState.invalidText, `invalid input value for enum public.day_type: "${slot.day_type}"`)
  }
  if (!(slot.period_number >= 1 && slot.period_number <= 9)) {
    raise(SqlState.check, 'new row violates check constraint', { details: 'class_enrollment_meeting_slots_period_number_check' })
  }
}

export interface EnrollmentSlotInsertOptions {
  /** `ON CONFLICT DO NOTHING`: an existing identical slot is kept and nothing fires. */
  onConflictDoNothing?: boolean
}

/** Inserts one slot. Returns false when it already existed and `onConflictDoNothing` was set. */
export function insertEnrollmentMeetingSlot(ctx: Ctx, enrollmentId: string, slot: MeetingSlot, options: EnrollmentSlotInsertOptions = {}): boolean {
  assertSlotConstraints(slot)
  const exists = ctx.db.get(
    'SELECT 1 FROM class_enrollment_meeting_slots WHERE enrollment_id = ? AND day_type = ? AND period_number = ?',
    enrollmentId, slot.day_type, slot.period_number,
  )
  if (exists) {
    if (options.onConflictDoNothing) return false
    throw new ApiError(SqlState.unique, 'duplicate key value violates unique constraint "class_enrollment_meeting_slot_enrollment_id_day_type_period_key"', {
      details: 'class_enrollment_meeting_slot_enrollment_id_day_type_period_key',
    })
  }
  ctx.db.run(
    'INSERT INTO class_enrollment_meeting_slots (id, enrollment_id, day_type, period_number, created_at) VALUES (?, ?, ?, ?, ?)',
    ctx.newId(), enrollmentId, slot.day_type, slot.period_number, ctx.now,
  )
  queueEnrollmentScheduleValidation(ctx, enrollmentId)
  return true
}

/** Inserts several slots in order. Returns how many rows were inserted. */
export function insertEnrollmentMeetingSlots(ctx: Ctx, enrollmentId: string, slots: MeetingSlot[], options: EnrollmentSlotInsertOptions = {}): number {
  let inserted = 0
  for (const slot of slots) if (insertEnrollmentMeetingSlot(ctx, enrollmentId, slot, options)) inserted += 1
  return inserted
}

/**
 * Deletes an enrollment's slots, or only the one matching `slot` when given.
 * Returns the number of rows deleted.
 */
export function deleteEnrollmentMeetingSlots(ctx: Ctx, enrollmentId: string, slot?: MeetingSlot): number {
  const result = slot
    ? ctx.db.run(
      'DELETE FROM class_enrollment_meeting_slots WHERE enrollment_id = ? AND day_type = ? AND period_number = ?',
      enrollmentId, slot.day_type, slot.period_number,
    )
    : ctx.db.run('DELETE FROM class_enrollment_meeting_slots WHERE enrollment_id = ?', enrollmentId)
  if (result.changes > 0) queueEnrollmentScheduleValidation(ctx, enrollmentId)
  return result.changes
}

export function listEnrollmentMeetingSlots(ctx: Ctx, enrollmentId: string): EnrollmentMeetingSlotRow[] {
  return ctx.db.all<EnrollmentMeetingSlotRow>(
    'SELECT * FROM class_enrollment_meeting_slots WHERE enrollment_id = ? ORDER BY day_type, period_number',
    enrollmentId,
  )
}

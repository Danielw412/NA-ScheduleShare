import type { Ctx } from '../core/context'
import { writeEventLog } from '../core/eventLog'
import { toJson } from '../core/values'
import { jsonFieldText } from '../domain/schedule/slots'
import type { ScheduleAction } from '../domain/schedule/types'

/**
 * Write helpers for `schedule_change_history`, the per-student record of
 * schedule edits. Implements the table's one trigger:
 *
 *  - `schedule_history_capture_event` (AFTER INSERT) → `capture_schedule_history_event`:
 *    the first `class_added` row of a student logs `schedule_created`;
 *    `class_removed` logs nothing (the enrollment trigger already logged the
 *    removal); every other action logs `schedule_class_changed`,
 *    `schedule_term_changed`, `schedule_period_changed` or
 *    `schedule_manually_edited` with the old and new values.
 *
 * Rows are never updated, and deletes fired no triggers.
 */

export interface ScheduleChangeHistoryInsert {
  student_id: string | null
  action: ScheduleAction
  previous_value?: unknown
  new_value?: unknown
  changed_by: string | null
}

export interface ScheduleChangeHistoryRow {
  id: string
  student_id: string | null
  action: ScheduleAction
  previous_value: string | null
  new_value: string | null
  changed_by: string | null
  created_at: string
}

const HISTORY_EVENTS: Partial<Record<ScheduleAction, string>> = {
  class_replaced: 'schedule_class_changed',
  term_changed: 'schedule_term_changed',
  meeting_slots_changed: 'schedule_period_changed',
}

/** `value ->> key` for a jsonb value: null unless `value` is an object with that key. */
function jsonObjectText(value: unknown, key: string): string | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null
  return jsonFieldText((value as Record<string, unknown>)[key])
}

/** Inserts one history row (stamped `ctx.now`) and returns its id. */
export function insertScheduleChangeHistory(ctx: Ctx, input: ScheduleChangeHistoryInsert): string {
  const id = ctx.newId()
  const previousValue = input.previous_value ?? null
  const newValue = input.new_value ?? null
  ctx.db.run(
    `INSERT INTO schedule_change_history (id, student_id, "action", previous_value, new_value, changed_by, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    id, input.student_id, input.action, toJson(previousValue), toJson(newValue), input.changed_by, ctx.now,
  )
  captureScheduleHistoryEvent(ctx, id, input.student_id, input.action, previousValue, newValue, input.changed_by)
  return id
}

/** `capture_schedule_history_event`. */
function captureScheduleHistoryEvent(
  ctx: Ctx, id: string, studentId: string | null, action: ScheduleAction, previousValue: unknown, newValue: unknown, changedBy: string | null,
): void {
  if (action === 'class_added') {
    const earlier = studentId !== null && ctx.db.get(
      'SELECT 1 FROM schedule_change_history WHERE student_id = ? AND id <> ? AND created_at <= ?',
      studentId, id, ctx.now,
    ) !== undefined
    if (!earlier) {
      writeEventLog(ctx, {
        category: 'audit', name: 'schedule_created', actorId: changedBy, subjectId: studentId,
        targetType: 'schedule', targetId: studentId, result: 'succeeded', metadata: {},
      })
    }
    return
  }
  if (action === 'class_removed') return
  writeEventLog(ctx, {
    category: 'audit', name: HISTORY_EVENTS[action] ?? 'schedule_manually_edited', actorId: changedBy, subjectId: studentId,
    targetType: 'class', targetId: jsonObjectText(newValue, 'class_id') ?? jsonObjectText(previousValue, 'class_id'),
    result: 'succeeded', metadata: { old_value: previousValue, new_value: newValue },
  })
}

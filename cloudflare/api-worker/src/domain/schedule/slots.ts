import type { Ctx } from '../../core/context'
import { ApiError, raise, SqlState } from '../../core/errors'
import { DAY_TYPES, type DayType, type MeetingSlot } from './types'

/**
 * Meeting-slot JSON: validation and comparison.
 *
 * Slots arrive as untrusted JSON (`[{"day_type": "A", "period_number": 3}]`).
 * The original functions read them with `jsonb_to_recordset`, which converts
 * each field with the column type's input function and therefore raises its
 * own errors (22023, 22P02, 22003) before any business rule runs. That
 * conversion is reproduced here so callers see the same error first.
 */

/** One converted record. Fields are null when the key is missing or JSON null. */
export interface SlotRecord {
  day_type: string | null
  period_number: number | null
}

/**
 * The record definitions the original functions used:
 *  - `text`: `(day_type text, period_number integer)` in `assert_valid_meeting_slots`;
 *  - `typed`: `(day_type public.day_type, period_number smallint)` everywhere else.
 */
export type SlotColumns = 'text' | 'typed'

function isJsonObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** jsonb's text output for a nested value: `", "` and `": "` separators, keys as stored. */
function jsonbText(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(jsonbText).join(', ')}]`
  if (isJsonObject(value)) return `{${Object.entries(value).map(([key, item]) => `${JSON.stringify(key)}: ${jsonbText(item)}`).join(', ')}}`
  if (typeof value === 'number') return numberText(value)
  return JSON.stringify(value)
}

function numberText(value: number): string {
  return Number.isInteger(value) ? BigInt(value).toString() : String(value)
}

/** The text a `jsonb_to_recordset` field converts from (`->>` semantics); null for a missing key or JSON null. */
export function jsonFieldText(value: unknown): string | null {
  if (value === null || value === undefined) return null
  if (typeof value === 'string') return value
  if (typeof value === 'number') return numberText(value)
  if (typeof value === 'boolean') return value ? 'true' : 'false'
  return jsonbText(value)
}

const INTEGER_TEXT = /^[ \t\n\v\f\r]*([+-]?)(0[xX](?:_?[0-9a-fA-F])+|0[oO](?:_?[0-7])+|0[bB](?:_?[01])+|[0-9](?:_?[0-9])*)[ \t\n\v\f\r]*$/

/**
 * Postgres `int4in` / `int2in`: optional surrounding whitespace and sign,
 * decimal digits or a `0x`/`0o`/`0b` literal, with single underscores
 * between digits.
 */
export function pgIntegerInput(text: string, type: 'integer' | 'smallint'): number {
  const match = INTEGER_TEXT.exec(text)
  if (!match) throw new ApiError(SqlState.invalidText, `invalid input syntax for type ${type}: "${text}"`)
  const digits = match[2].replace(/_/g, '')
  const magnitude = /^0[xXoObB]/.test(digits) ? BigInt(digits.toLowerCase()) : BigInt(digits)
  const value = match[1] === '-' ? -magnitude : magnitude
  const [minimum, maximum] = type === 'integer' ? [-2147483648n, 2147483647n] : [-32768n, 32767n]
  if (value < minimum || value > maximum) throw new ApiError('22003', `value "${text}" is out of range for type ${type}`)
  return Number(value)
}

function dayTypeInput(text: string): DayType {
  if ((DAY_TYPES as readonly string[]).includes(text)) return text as DayType
  throw new ApiError(SqlState.invalidText, `invalid input value for enum public.day_type: "${text}"`)
}

/**
 * `jsonb_to_recordset(input) as (day_type ..., period_number ...)`: every
 * element converted, in order. NULL input yields no rows.
 */
export function slotRecords(input: unknown, columns: SlotColumns): SlotRecord[] {
  if (input === null || input === undefined) return []
  if (!Array.isArray(input)) raise(SqlState.invalidParameter, 'cannot call jsonb_to_recordset on a non-array')
  if (!input.every(isJsonObject)) raise(SqlState.invalidParameter, 'argument of jsonb_to_recordset must be an array of objects')
  return (input as Record<string, unknown>[]).map((item) => {
    const dayText = jsonFieldText(item.day_type)
    const day = dayText === null ? null : columns === 'typed' ? dayTypeInput(dayText) : dayText
    const periodText = jsonFieldText(item.period_number)
    const period = periodText === null ? null : pgIntegerInput(periodText, columns === 'typed' ? 'smallint' : 'integer')
    return { day_type: day, period_number: period }
  })
}

/**
 * Converts slot JSON that has already passed validation into typed slots, in
 * input order (what `insert ... select from jsonb_to_recordset(...)` wrote).
 */
export function toMeetingSlots(input: unknown): MeetingSlot[] {
  return slotRecords(input, 'typed').map((record) => {
    if (record.day_type === null || record.period_number === null) raise(SqlState.check, 'invalid_meeting_slot')
    return { day_type: record.day_type as DayType, period_number: record.period_number }
  })
}

/** `jsonb_array_length`, with `coalesce(..., 0)` for NULL. */
function arrayLengthOrZero(input: unknown): number {
  if (input === null || input === undefined) return 0
  if (!Array.isArray(input)) raise(SqlState.invalidParameter, 'cannot get array length of a non-array')
  return input.length
}

function countByDay(records: SlotRecord[]): Map<string | null, SlotRecord[]> {
  const groups = new Map<string | null, SlotRecord[]>()
  for (const record of records) {
    const group = groups.get(record.day_type)
    if (group) group.push(record)
    else groups.set(record.day_type, [record])
  }
  return groups
}

/** `min`/`max` over a group, ignoring NULL like the SQL aggregates (null when every value is NULL). */
function periodRange(records: SlotRecord[]): { first: number | null; last: number | null } {
  const periods = records.map((record) => record.period_number).filter((period): period is number => period !== null)
  if (periods.length === 0) return { first: null, last: null }
  return { first: Math.min(...periods), last: Math.max(...periods) }
}

/** SQL `a <> b` in a WHERE/HAVING position: NULL counts as false. */
function differs(left: number | null, right: number | null): boolean {
  return left !== null && right !== null && left !== right
}

/**
 * `private.assert_valid_meeting_slots(slots, is_double)`: a class pattern of
 * one to four distinct A/B slots in periods 1 to 9. A normal class meets at
 * most once per day; a double-period class meets in two consecutive periods
 * on at least one day and never more than two.
 */
export function assertValidMeetingSlots(input: unknown, isDouble: boolean | null): void {
  if (isDouble === null) raise(SqlState.check, 'double_period_selection_required')
  if (!Array.isArray(input)) raise(SqlState.check, 'meeting_slots_required')
  if (input.length === 0) raise(SqlState.check, 'meeting_slots_required')
  if (input.length > 4) raise(SqlState.check, 'too_many_meeting_slots')
  if (input.some((item) => !isJsonObject(item) || !('day_type' in item) || !('period_number' in item))) {
    raise(SqlState.check, 'invalid_meeting_slot')
  }
  const records = slotRecords(input, 'text')
  if (records.some((record) => record.day_type === null || record.period_number === null
    || (record.day_type !== 'A' && record.day_type !== 'B') || record.period_number < 1 || record.period_number > 9)) {
    raise(SqlState.check, 'invalid_meeting_slot')
  }
  const distinct = new Set(records.map((record) => `${record.day_type}:${record.period_number}`))
  if (distinct.size !== records.length) raise(SqlState.check, 'duplicate_meeting_slot')

  const groups = [...countByDay(records).values()]
  if (!isDouble && groups.some((group) => group.length > 1)) raise(SqlState.check, 'normal_class_multiple_periods')
  if (isDouble) {
    if (groups.some((group) => group.length > 2)) raise(SqlState.check, 'double_period_too_many_slots')
    if (groups.some((group) => {
      const { first, last } = periodRange(group)
      return group.length === 2 && first !== null && last !== null && last !== first + 1
    })) {
      raise(SqlState.check, 'double_period_slots_not_consecutive')
    }
    if (!groups.some((group) => group.length === 2)) raise(SqlState.check, 'double_period_requires_two_slots')
  }
}

/** `private.meeting_slots_have_multiple_periods(slots)`: some day has more than one slot. */
export function meetingSlotsHaveMultiplePeriods(input: unknown): boolean {
  return [...countByDay(slotRecords(input, 'typed')).values()].some((group) => group.length > 1)
}

/**
 * `private.assert_valid_enrollment_meeting_slots(slots)`: a student's own
 * attendance pattern. Whether it is a double period is derived from the slots.
 */
export function assertValidEnrollmentMeetingSlots(input: unknown): void {
  assertValidMeetingSlots(input, meetingSlotsHaveMultiplePeriods(input))
  if (arrayLengthOrZero(input) > 4) raise(SqlState.check, 'too_many_meeting_slots')
  const groups = [...countByDay(slotRecords(input, 'typed')).values()]
  if (groups.some((group) => {
    const { first, last } = periodRange(group)
    return group.length > 2 || (group.length === 2 && last !== null && first !== null && differs(last, first + 1))
  })) {
    raise(SqlState.check, 'invalid_multiple_period_schedule')
  }
}

/** `private.meeting_slots_equal(left, right)`: the same set of day/period slots. */
export function meetingSlotsEqual(left: unknown, right: unknown): boolean {
  if (arrayLengthOrZero(left) !== arrayLengthOrZero(right)) return false
  const rightRecords = slotRecords(right, 'typed')
  return slotRecords(left, 'typed').every((leftSlot) => rightRecords.some((rightSlot) =>
    leftSlot.day_type !== null && leftSlot.period_number !== null
    && rightSlot.day_type === leftSlot.day_type && rightSlot.period_number === leftSlot.period_number))
}

/** `private.meeting_periods_equal(left, right)`: the same set of periods, ignoring the day. */
export function meetingPeriodsEqual(left: unknown, right: unknown): boolean {
  const leftRecords = slotRecords(left ?? [], 'typed')
  const rightRecords = slotRecords(right ?? [], 'typed')
  const covered = (from: SlotRecord[], to: SlotRecord[]) => from.every((slot) =>
    slot.period_number !== null && to.some((other) => other.period_number === slot.period_number))
  return covered(leftRecords, rightRecords) && covered(rightRecords, leftRecords)
}

const SLOT_ORDER = 'ORDER BY day_type, period_number'

/** `private.class_slots_json(class_id)`: a class's default slots, ordered by day then period. */
export function classSlotsJson(ctx: Ctx, classId: string | null): MeetingSlot[] {
  if (classId === null) return []
  return ctx.db.all<MeetingSlot>(`SELECT day_type, period_number FROM class_meeting_slots WHERE class_id = ? ${SLOT_ORDER}`, classId)
}

/** `private.enrollment_slots_json(enrollment_id)`: a student's own slots for one enrollment, ordered by day then period. */
export function enrollmentSlotsJson(ctx: Ctx, enrollmentId: string | null): MeetingSlot[] {
  if (enrollmentId === null) return []
  return ctx.db.all<MeetingSlot>(
    `SELECT day_type, period_number FROM class_enrollment_meeting_slots WHERE enrollment_id = ? ${SLOT_ORDER}`,
    enrollmentId,
  )
}

import type { Ctx } from '../core/context'
import { raise, SqlState } from '../core/errors'
import { charLength, trimSpaces } from '../core/normalize'

/**
 * Write helpers for `bell_schedule_blocks`. Every insert of this table goes
 * through here, because this is where the original trigger lives:
 *
 *  - `bell_schedule_blocks_validate` (BEFORE INSERT OR UPDATE) →
 *    `private.validate_bell_schedule_block`: no two blocks of one schedule may
 *    overlap in time, and time order must follow `position`.
 *
 * The trigger ran before the table's constraints, so its errors win over a
 * check violation; the checks are then validated here in the same spirit so
 * the caller sees `23514` before any uniqueness failure, as in Postgres.
 * Deletes have no trigger (the cascade from a definition fires nothing).
 */

export type BellBlockKind = 'class' | 'non_class'

export interface BellScheduleBlockInput {
  scheduleId: string
  position: number
  blockKind: BellBlockKind
  label: string
  periodNumber: number | null
  /** `HH:MM:SS`. */
  startTime: string
  /** `HH:MM:SS`. */
  endTime: string
}

/** `private.validate_bell_schedule_block()`: the BEFORE INSERT OR UPDATE trigger body. */
function validateBellScheduleBlock(ctx: Ctx, block: { id: string; scheduleId: string; position: number; startTime: string; endTime: string }): void {
  const overlaps = ctx.db.get(
    `SELECT 1 FROM bell_schedule_blocks
     WHERE schedule_id = ? AND id <> ? AND ? < end_time AND start_time < ?`,
    block.scheduleId, block.id, block.startTime, block.endTime,
  )
  if (overlaps) raise(SqlState.check, 'bell_schedule_blocks_overlap')
  const outOfOrder = ctx.db.get(
    `SELECT 1 FROM bell_schedule_blocks
     WHERE schedule_id = ? AND id <> ?
       AND (("position" < ? AND end_time > ?) OR ("position" > ? AND start_time < ?))`,
    block.scheduleId, block.id, block.position, block.startTime, block.position, block.endTime,
  )
  if (outOfOrder) raise(SqlState.check, 'bell_schedule_blocks_out_of_order')
}

function checkViolation(constraint: string): never {
  raise(SqlState.check, `new row for relation "bell_schedule_blocks" violates check constraint "${constraint}"`, { details: constraint })
}

/** The table's CHECK constraints, in the order Postgres evaluated them (by constraint name). */
function assertBlockConstraints(block: BellScheduleBlockInput): void {
  if (!(block.startTime < block.endTime)) checkViolation('bell_schedule_block_time_order')
  if (block.blockKind !== 'class' && block.blockKind !== 'non_class') checkViolation('bell_schedule_blocks_block_kind_check')
  const labelLength = charLength(trimSpaces(block.label))
  if (labelLength < 1 || labelLength > 80) checkViolation('bell_schedule_blocks_label_check')
  if (block.periodNumber !== null && (block.periodNumber < 1 || block.periodNumber > 9)) checkViolation('bell_schedule_blocks_period_number_check')
  if (block.position < 1 || block.position > 30) checkViolation('bell_schedule_blocks_position_check')
  const kindMatchesPeriod = (block.blockKind === 'class' && block.periodNumber !== null)
    || (block.blockKind === 'non_class' && block.periodNumber === null)
  if (!kindMatchesPeriod) checkViolation('bell_schedule_period_kind')
}

/** `smallint` columns rejected out-of-range values while the row was formed, before any trigger ran. */
function assertSmallint(value: number | null): void {
  if (value !== null && (value < -32768 || value > 32767)) raise('22003', 'smallint out of range')
}

/** Inserts one block and returns its id. Uniqueness (position, period number) is left to the indexes, which Postgres checked last. */
export function insertBellScheduleBlock(ctx: Ctx, block: BellScheduleBlockInput): string {
  assertSmallint(block.position)
  assertSmallint(block.periodNumber)
  const id = ctx.newId()
  validateBellScheduleBlock(ctx, { id, scheduleId: block.scheduleId, position: block.position, startTime: block.startTime, endTime: block.endTime })
  assertBlockConstraints(block)
  ctx.db.run(
    `INSERT INTO bell_schedule_blocks (id, schedule_id, "position", block_kind, label, period_number, start_time, end_time, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    id, block.scheduleId, block.position, block.blockKind, block.label, block.periodNumber, block.startTime, block.endTime, ctx.clock(),
  )
  return id
}

/** Deletes every block of a schedule (no trigger fired on delete). */
export function deleteBellScheduleBlocks(ctx: Ctx, scheduleId: string): void {
  ctx.db.run('DELETE FROM bell_schedule_blocks WHERE schedule_id = ?', scheduleId)
}

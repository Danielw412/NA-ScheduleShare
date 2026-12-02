import type { Ctx } from '../../core/context'
import { raise, SqlState } from '../../core/errors'
import { writeEventLog } from '../../core/eventLog'
import { fromJson } from '../../core/values'
import { jsonbField, jsonbTypeof } from '../schedule-engine/jsonb'
import { currentScheduleLogSnapshot } from '../schedule/enrollment'
import { jsonbBuildObject, jsonbConcat, jsonbPath } from './jsonb'
import { learnCourseAliasesFromImportMetadata } from './learning'

/**
 * The import's activity-log events: those the browser reports about the
 * student's own import, and the outcome the server-side importer records.
 */

const IMPORT_EVENTS = [
  'schedule_import_started', 'schedule_import_succeeded', 'schedule_import_failed',
  'schedule_import_partially_succeeded', 'schedule_import_needs_review',
  'schedule_import_review_completed', 'schedule_import_review_skipped',
  'schedule_import_corrected', 'schedule_import_rejected', 'schedule_import_rate_limited',
  'schedule_import_invalid_image', 'schedule_import_no_schedule_detected',
  'schedule_import_course_unmatched', 'schedule_import_period_uncertain',
  'schedule_import_conflict_detected',
]

/** Events enriched with what the server-side importer recorded for the same import. */
const BACKEND_ENRICHED_EVENTS = [
  'schedule_import_review_completed', 'schedule_import_corrected', 'schedule_import_conflict_detected',
  'schedule_import_failed', 'schedule_import_no_schedule_detected', 'schedule_import_course_unmatched',
  'schedule_import_period_uncertain',
]

/** Events after which the student's final schedule is recorded and aliases are learned. */
const CORRECTION_EVENTS = ['schedule_import_review_completed', 'schedule_import_corrected']

const EVENT_TYPE_NOT_NULL = 'null value in column "event_type" of relation "event_logs" violates not-null constraint'

/** The metadata of the newest backend event of this import, written for this student or for no one; SQL NULL when there is none. */
function backendImportMetadata(ctx: Ctx, backendEventName: string, actorId: string, importId: string | null): unknown {
  if (importId === null) return undefined
  const metadata = ctx.db.value<string>(
    `SELECT metadata FROM event_logs
     WHERE log_category = 'import' AND event_type = ? AND target_type = 'schedule_import' AND target_id = ?
       AND (actor_user_id = ? OR actor_user_id IS NULL)
     ORDER BY created_at DESC, id DESC LIMIT 1`,
    backendEventName, importId, actorId,
  )
  return metadata === undefined ? undefined : fromJson(metadata)
}

/** Counts one more import for the student (`user_activity_metrics.schedule_import_count`). */
function countScheduleImport(ctx: Ctx, actorId: string): void {
  ctx.db.run(
    `INSERT INTO user_activity_metrics (user_id, schedule_import_count, updated_at) VALUES (?, 1, ?)
     ON CONFLICT (user_id) DO UPDATE SET schedule_import_count = user_activity_metrics.schedule_import_count + 1, updated_at = excluded.updated_at`,
    actorId, ctx.now,
  )
}

/**
 * `private.record_schedule_import_event(event_name, import_id, event_result, event_metadata)`:
 * logs one step of the caller's import. Review, correction, conflict and
 * failure events carry the server-side importer's details for the same
 * import; review and correction events also record the student's final
 * schedule and learn course aliases from the corrections. A started import
 * counts towards the student's activity metrics.
 */
export function recordScheduleImportEvent(ctx: Ctx, eventName: string | null, importId: string | null, eventResult: string | null, eventMetadata: unknown): void {
  const actorId = ctx.userId
  if (actorId === null) raise(SqlState.forbidden, 'authentication_required')
  // `event_name not in (...)` is not true for NULL: a NULL name reaches the insert and fails NOT NULL there.
  if (eventName !== null && !IMPORT_EVENTS.includes(eventName)) raise(SqlState.invalidParameter, 'unsupported_import_event')

  let enriched: unknown = eventMetadata ?? {}
  if (eventName !== null && BACKEND_ENRICHED_EVENTS.includes(eventName)) {
    const backendEventName = eventName === 'schedule_import_failed' || eventName === 'schedule_import_no_schedule_detected'
      ? 'schedule_import_backend_failed'
      : 'schedule_import_backend_succeeded'
    const backend = backendImportMetadata(ctx, backendEventName, actorId, importId)
    // `if backend_metadata is not null`: a stored JSON null is SQL-not-null as a jsonb value.
    if (backend !== undefined) {
      enriched = jsonbConcat(enriched, jsonbBuildObject({
        backend_import_details: backend,
        original_importer_read: jsonbField(backend, 'what_was_read'),
        importer_attempt: jsonbField(backend, 'what_was_tried'),
        importer_failure: jsonbField(backend, 'failure_cause'),
      }))
    }
  }

  if (eventName !== null && CORRECTION_EVENTS.includes(eventName)) {
    const finalSchedule = currentScheduleLogSnapshot(ctx, actorId)
    enriched = jsonbConcat(enriched, {
      corrected_to: finalSchedule,
      final_schedule_class_count: finalSchedule.length,
      correction_recorded_after_atomic_replace: true,
    })
    const learnedAliasCount = learnCourseAliasesFromImportMetadata(ctx, actorId, importId, enriched)
    enriched = jsonbConcat(enriched, { learned_course_alias_count: learnedAliasCount })
  }

  if (eventName === null) raise(SqlState.notNull, EVENT_TYPE_NOT_NULL)
  writeEventLog(ctx, {
    category: 'import', name: eventName, actorId, subjectId: actorId, targetType: 'schedule_import', targetId: importId,
    result: eventResult === '' ? null : eventResult,
    metadata: jsonbConcat(enriched, { import_id: importId }),
  })

  if (eventName === 'schedule_import_started') countScheduleImport(ctx, actorId)
}

/**
 * `private.record_schedule_import_backend_event(actor_id, import_id, event_result, event_metadata)`:
 * the server-side importer's outcome for one import (signed in or guest),
 * with the number of images it was given.
 */
export function recordScheduleImportBackendEvent(ctx: Ctx, actorId: string | null, importId: string | null, eventResult: string | null, eventMetadata: unknown): void {
  if (importId === null) raise(SqlState.invalidParameter, 'invalid_import_id')
  // `event_result not in (...)` is not true for NULL: a NULL result is logged as a failure with no result.
  if (eventResult !== null && eventResult !== 'succeeded' && eventResult !== 'failed') raise(SqlState.invalidParameter, 'invalid_import_result')
  const metadata = eventMetadata ?? {}
  if (jsonbTypeof(metadata) !== 'object') raise(SqlState.invalidParameter, 'invalid_import_metadata')
  if (actorId !== null && ctx.db.get('SELECT 1 FROM profiles WHERE id = ?', actorId) === undefined) raise(SqlState.notFound, 'user_not_found')

  const imageMetadata = jsonbPath(eventMetadata ?? undefined, ['what_was_tried', 'image_metadata'])
  writeEventLog(ctx, {
    category: 'import',
    name: eventResult === 'succeeded' ? 'schedule_import_backend_succeeded' : 'schedule_import_backend_failed',
    actorId, subjectId: actorId, targetType: 'schedule_import', targetId: importId, result: eventResult,
    metadata: jsonbConcat(metadata, {
      import_id: importId,
      input_image_count: jsonbTypeof(imageMetadata) === 'array' ? (imageMetadata as unknown[]).length : 0,
    }),
  })
}

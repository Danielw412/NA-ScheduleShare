import { SECONDS, type Ctx } from '../../core/context'
import { ApiError, raise, SqlState } from '../../core/errors'
import { writeEventLog } from '../../core/eventLog'
import { requireActiveUser } from '../../core/guards'
import { consumeRateLimit } from '../../core/rateLimit'
import { bool, canonicalUuid, fromJson, isUuid } from '../../core/values'
import { getScheduleEngineJob } from '../../tables/scheduleEngineJobs'
import { replaceEnrollment } from '../schedule/changes'
import { replaceScheduleFromImport } from '../schedule/importReplace'
import { enrollmentSlotsJson } from '../schedule/slots'
import { jsonbField, jsonbFieldText, jsonbTypeof } from './jsonb'

/**
 * Making a completed Schedule Engine prediction the student's schedule.
 */

function resultInvalid(): never {
  raise(SqlState.check, 'schedule_engine_result_invalid')
}

/** `nullif(coalesce(e ->> 'changed_from_enrollment_id', e ->> 'enrollment_id'), '')`: the enrollment a predicted entry came from. */
function originText(entry: unknown): string | null {
  const text = jsonbFieldText(entry, 'changed_from_enrollment_id') ?? jsonbFieldText(entry, 'enrollment_id')
  return text === '' ? null : text
}

/** The predicted schedule as the rows `replace_schedule_from_import` takes. */
function importRowsOf(schedule: unknown[]): Record<string, unknown>[] {
  return schedule.map((entry) => ({
    existing_class_id: jsonbFieldText(entry, 'class_id'),
    course_name_id: jsonbFieldText(entry, 'course_id'),
    teacher_last_name: jsonbFieldText(entry, 'teacher_last_name'),
    academic_term: jsonbFieldText(entry, 'academic_term'),
    meeting_slots: jsonbField(entry, 'meeting_slots') ?? null,
  }))
}

/**
 * Whether the student's schedule changed since the request was made: every
 * enrollment the request and the prediction started from must still be
 * exactly the student's active enrollments, none touched after the job was
 * created.
 */
function isStale(ctx: Ctx, actorId: string, originIds: Set<string>, jobCreatedAt: string): boolean {
  const active = ctx.db.all<{ id: string; updated_at: string }>(
    'SELECT id, updated_at FROM class_enrollments WHERE student_id = ? AND active = 1',
    actorId,
  )
  const activeIds = new Set(active.map((row) => row.id))
  return originIds.size === 0
    || originIds.size !== active.length
    || [...originIds].some((id) => !activeIds.has(id))
    || active.some((row) => row.updated_at > jobCreatedAt)
}

/**
 * The importer folds complementary semester Lunch rows into one full-year
 * enrollment; re-expand each into Semester 1 + Semester 2 rows, as personal
 * attendance requires.
 */
function reexpandFullYearLunches(ctx: Ctx, actorId: string): void {
  const lunches = ctx.db.all<{ id: string; class_id: string }>(
    `SELECT enrollment.id, enrollment.class_id
     FROM class_enrollments enrollment
     JOIN classes class_record ON class_record.id = enrollment.class_id
     JOIN course_names course_name ON course_name.id = class_record.course_name_id
     WHERE enrollment.student_id = ? AND enrollment.active = 1 AND enrollment.academic_term = 'full_year'
       AND course_name.term_policy = 'lunch'
     ORDER BY enrollment.created_at, enrollment.id`,
    actorId,
  )
  for (const lunch of lunches) {
    replaceEnrollment(ctx, lunch.id, lunch.class_id, 'full_year', false, enrollmentSlotsJson(ctx, lunch.id))
  }
}

/**
 * `private.apply_schedule_engine_prediction(target_job_id, target_rank)`:
 * replaces the caller's schedule with prediction 1 to 3 of one of their
 * completed jobs, through `replace_schedule_from_import`, provided the
 * schedule has not changed since the request (`schedule_engine_prediction_stale`,
 * 40001). Rate limited (`schedule_engine_apply`, 6 an hour). Returns the
 * number of active enrollments afterwards.
 */
export function applyScheduleEnginePredictionPrivate(ctx: Ctx, jobId: string | null, rank: number | null): number {
  const actorId = requireActiveUser(ctx)
  consumeRateLimit(ctx, actorId, 'schedule_engine_apply', 6, SECONDS.hour)

  if (rank !== null && (rank < 1 || rank > 3)) raise(SqlState.check, 'schedule_engine_result_rank_invalid')
  const job = jobId === null ? undefined : getScheduleEngineJob(ctx, jobId)
  if (!job || job.user_id !== actorId) raise(SqlState.notFound, 'schedule_engine_prediction_not_found')
  if (job.status !== 'completed') raise(SqlState.check, 'schedule_engine_job_not_completed')

  const result = rank === null ? undefined : ctx.db.get<{ prediction: string; development_placeholder: number }>(
    'SELECT prediction, development_placeholder FROM schedule_engine_results WHERE job_id = ? AND "rank" = ?',
    job.id, rank,
  )
  if (!result) raise(SqlState.notFound, 'schedule_engine_prediction_not_found')
  if (bool(result.development_placeholder) === true) raise(SqlState.check, 'schedule_engine_development_result_not_applicable')

  const schedule = jsonbField(fromJson(result.prediction), 'schedule')
  // `jsonb_typeof(...) <> 'array' or jsonb_array_length(...) = 0` is NULL, not true, when the key is missing.
  if (schedule !== undefined && (jsonbTypeof(schedule) !== 'array' || (schedule as unknown[]).length === 0)) resultInvalid()
  const entries = Array.isArray(schedule) ? schedule : []
  if (entries.some((entry) => originText(entry) === null)) resultInvalid()

  const originIds = new Set(ctx.db.all<{ enrollment_id: string }>(
    'SELECT enrollment_id FROM schedule_engine_replacements WHERE job_id = ? AND enrollment_id IS NOT NULL',
    job.id,
  ).map((row) => row.enrollment_id))
  for (const entry of entries) {
    const text = originText(entry) as string
    if (!isUuid(text)) resultInvalid()
    originIds.add(canonicalUuid(text))
  }

  if (isStale(ctx, actorId, originIds, job.created_at)) raise(SqlState.serialization, 'schedule_engine_prediction_stale')

  // `jsonb_agg` over no entries is NULL, which the importer rejects as `invalid_import_schedule`.
  replaceScheduleFromImport(ctx, entries.length === 0 ? null : importRowsOf(entries))
  reexpandFullYearLunches(ctx, actorId)

  const appliedCount = ctx.db.value<number>('SELECT count(*) FROM class_enrollments WHERE student_id = ? AND active = 1', actorId) ?? 0
  writeEventLog(ctx, {
    category: 'audit', name: 'schedule_engine_prediction_applied', actorId, subjectId: actorId,
    targetType: 'schedule_engine_job', targetId: job.id, result: 'succeeded',
    metadata: { prediction_rank: rank, active_enrollment_count: appliedCount },
  })
  return appliedCount
}

/**
 * `public.apply_schedule_engine_prediction(p_job_id, p_rank)`: calls the
 * private function (the original first took a per-user advisory lock, which
 * a single Durable Object does not need) and reports a stale prediction as a
 * non-retryable P0001 instead of a serialization failure.
 */
export function applyScheduleEnginePrediction(ctx: Ctx, jobId: string | null, rank: number | null): number {
  try {
    return applyScheduleEnginePredictionPrivate(ctx, jobId, rank)
  } catch (error) {
    if (error instanceof ApiError && error.code === SqlState.serialization && error.message === 'schedule_engine_prediction_stale') {
      raise(SqlState.raised, 'schedule_engine_prediction_stale')
    }
    throw error
  }
}

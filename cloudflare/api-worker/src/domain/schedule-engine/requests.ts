import type { Ctx } from '../../core/context'
import { ApiError, raise, SqlState } from '../../core/errors'
import { writeEventLog } from '../../core/eventLog'
import { requireActiveUser, requireAdmin } from '../../core/guards'
import { pgLower, trimSpaces } from '../../core/normalize'
import { canonicalUuid, isUuid } from '../../core/values'
import { getScheduleEngineJob, insertScheduleEngineJob, updateScheduleEngineJob, type ScheduleEngineJobRow } from '../../tables/scheduleEngineJobs'
import { jsonbField, jsonbFieldText, jsonbTypeof, type JsonObject } from './jsonb'
import { clampLimit, scheduleEngineJobPayload } from './payload'

/**
 * The student and administrator side of the Schedule Engine queue: submitting,
 * cancelling and reading one's own requests, and the administrative queue view.
 */

// ------------------------------------------------------------ submission

/** `submitted.value::uuid`: Postgres rejected malformed text with 22P02. */
function castUuid(text: string): string {
  if (!isUuid(text)) throw new ApiError(SqlState.invalidText, `invalid input syntax for type uuid: "${text}"`)
  return canonicalUuid(text)
}

/** A request's two id lists, each SQL NULL when the key was missing. */
interface RequestLists {
  enrollmentIds: unknown
  replacementCourseIds: unknown
}

/**
 * Reads the request in either shape: the current object
 * `{ enrollment_ids, replacement_course_ids }`, or the array of
 * `{ enrollment_id, replacement_course_id }` pairs older clients sent.
 */
function requestLists(replacements: unknown): RequestLists {
  const type = jsonbTypeof(replacements)
  if (type === 'object') {
    return { enrollmentIds: jsonbField(replacements, 'enrollment_ids'), replacementCourseIds: jsonbField(replacements, 'replacement_course_ids') }
  }
  if (type === 'array') {
    // Compatibility for clients deployed before the independent-set redesign: `item ->> key` per element.
    const items = replacements as unknown[]
    return {
      enrollmentIds: items.map((item) => jsonbFieldText(item, 'enrollment_id')),
      replacementCourseIds: items.map((item) => jsonbFieldText(item, 'replacement_course_id')),
    }
  }
  raise(SqlState.invalidParameter, 'schedule_engine_request_must_be_object')
}

/** `jsonb_array_elements(x)`: an array's elements; SQL NULL yields no rows (non-arrays were rejected earlier). */
function elements(value: unknown): unknown[] {
  return Array.isArray(value) ? value : []
}

/** SQL `a <> b` that is NULL (not true) when either side is NULL. */
function differs<T>(left: T | null, right: T | null): boolean {
  return left !== null && right !== null && left !== right
}

/** `x not between 1 and 3`, NULL when x is NULL. */
function outsideOneToThree(count: number | null): boolean {
  return count !== null && (count < 1 || count > 3)
}

function isBlankOrNotString(value: unknown): boolean {
  return typeof value !== 'string' || trimSpaces(value) === ''
}

/** The request validation of `private.create_schedule_engine_job`, in the original order. */
function validateRequest(ctx: Ctx, actorId: string, lists: RequestLists): { sourceCount: number | null; replacementCount: number | null } {
  const { enrollmentIds, replacementCourseIds } = lists
  // Three-valued: a missing list is NULL, which makes `<> 'array'` NULL rather than true.
  const enrollmentType = jsonbTypeof(enrollmentIds)
  const replacementType = jsonbTypeof(replacementCourseIds)
  if (differs(enrollmentType, 'array') || differs(replacementType, 'array')) raise(SqlState.check, 'schedule_engine_request_incomplete')

  const sourceCount = Array.isArray(enrollmentIds) ? enrollmentIds.length : null
  const replacementCount = Array.isArray(replacementCourseIds) ? replacementCourseIds.length : null
  if (outsideOneToThree(sourceCount)) raise(SqlState.check, 'schedule_engine_source_count_invalid')
  if (outsideOneToThree(replacementCount)) raise(SqlState.check, 'schedule_engine_replacement_course_count_invalid')

  if (elements(enrollmentIds).some(isBlankOrNotString) || elements(replacementCourseIds).some(isBlankOrNotString)) {
    raise(SqlState.check, 'schedule_engine_request_incomplete')
  }
  const enrollmentTexts = elements(enrollmentIds) as string[]
  const courseTexts = elements(replacementCourseIds) as string[]

  if (differs(new Set(enrollmentTexts).size, sourceCount)) raise(SqlState.unique, 'schedule_engine_duplicate_enrollment')

  // A catalogue course may be requested twice only when it is a Study Hall (matched by exact id text).
  const occurrences = new Map<string, number>()
  for (const text of courseTexts) occurrences.set(text, (occurrences.get(text) ?? 0) + 1)
  for (const [text, count] of occurrences) {
    if (count < 2) continue
    const name = ctx.db.value<string>('SELECT name FROM course_names WHERE id = ?', text)
    if (name === undefined || !pgLower(trimSpaces(name)).startsWith('study hall')) {
      raise(SqlState.unique, 'schedule_engine_duplicate_replacement_course')
    }
  }

  for (const text of enrollmentTexts) {
    const owned = ctx.db.get(
      'SELECT 1 FROM class_enrollments WHERE id = ? AND student_id = ? AND active = 1',
      castUuid(text), actorId,
    )
    if (!owned) raise(SqlState.forbidden, 'schedule_engine_enrollment_not_owned')
  }

  for (const text of courseTexts) {
    const active = ctx.db.get(`SELECT 1 FROM course_names WHERE id = ? AND status = 'active'`, castUuid(text))
    if (!active) raise(SqlState.foreignKey, 'schedule_engine_replacement_course_invalid')
  }

  const targetCourseIds = courseTexts.map(castUuid)
  for (const text of enrollmentTexts) {
    const currentCourseId = ctx.db.value<string>(
      `SELECT class_record.course_name_id FROM class_enrollments enrollment
       JOIN classes class_record ON class_record.id = enrollment.class_id WHERE enrollment.id = ?`,
      castUuid(text),
    )
    if (currentCourseId !== undefined && targetCourseIds.includes(currentCourseId)) {
      raise(SqlState.check, 'schedule_engine_same_course_replacement')
    }
  }
  return { sourceCount, replacementCount }
}

/** Snapshots the requested source enrollments and replacement courses onto the job. */
function insertRequestSnapshots(ctx: Ctx, jobId: string, actorId: string, lists: RequestLists): void {
  elements(lists.enrollmentIds).forEach((text, index) => {
    const source = ctx.db.get<{ enrollment_id: string; course_id: string; course_name: string }>(
      `SELECT enrollment.id AS enrollment_id, current_course.id AS course_id, current_course.name AS course_name
       FROM class_enrollments enrollment
       JOIN classes class_record ON class_record.id = enrollment.class_id
       JOIN course_names current_course ON current_course.id = class_record.course_name_id
       WHERE enrollment.id = ? AND enrollment.student_id = ? AND enrollment.active = 1`,
      castUuid(text as string), actorId,
    )
    if (!source) return
    ctx.db.run(
      `INSERT INTO schedule_engine_replacements (id, job_id, "position", enrollment_id, current_course_name_id, current_course_name,
         replacement_course_name_id, replacement_course_name, created_at)
       VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, ?)`,
      ctx.newId(), jobId, index + 1, source.enrollment_id, source.course_id, source.course_name, ctx.now,
    )
  })
  elements(lists.replacementCourseIds).forEach((text, index) => {
    const course = ctx.db.get<{ id: string; name: string }>(
      `SELECT id, name FROM course_names WHERE id = ? AND status = 'active'`,
      castUuid(text as string),
    )
    if (!course) return
    ctx.db.run(
      `INSERT INTO schedule_engine_replacement_courses (id, job_id, "position", course_name_id, course_name, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
      ctx.newId(), jobId, index + 1, course.id, course.name, ctx.now,
    )
  })
}

/**
 * `private.create_schedule_engine_job(p_replacements, p_email_notification)`:
 * queues a request to replace one to three of the caller's current courses
 * with one to three catalogue courses. At most five requests may be active.
 *
 * Preserved quirk of the original: an object without either list passes every
 * check (each comparison is NULL) and queues a job with no courses.
 */
export function createScheduleEngineJob(ctx: Ctx, replacements: unknown, emailNotification: boolean | null): string {
  const actorId = requireActiveUser(ctx)
  const activeJobs = ctx.db.value<number>(
    `SELECT count(*) FROM schedule_engine_jobs WHERE user_id = ? AND status IN ('queued', 'processing')`,
    actorId,
  ) ?? 0
  if (activeJobs >= 5) raise(SqlState.check, 'schedule_engine_too_many_active_jobs')

  const lists = requestLists(replacements)
  const { sourceCount, replacementCount } = validateRequest(ctx, actorId, lists)

  const notify = emailNotification ?? true
  const jobId = insertScheduleEngineJob(ctx, { userId: actorId, emailNotification: notify })
  insertRequestSnapshots(ctx, jobId, actorId, lists)

  writeEventLog(ctx, {
    category: 'audit', name: 'schedule_engine_request_submitted', actorId, subjectId: actorId,
    targetType: 'schedule_engine_job', targetId: jobId, result: 'succeeded',
    metadata: { source_course_count: sourceCount, replacement_course_count: replacementCount, email_notification: notify },
  })
  return jobId
}

// ------------------------------------------------------------ own requests

/** `private.cancel_my_schedule_engine_job(p_job_id)`: withdraws one of the caller's queued requests. */
export function cancelMyScheduleEngineJob(ctx: Ctx, jobId: string | null): void {
  const actorId = requireActiveUser(ctx)
  const job = jobId === null ? undefined : getScheduleEngineJob(ctx, jobId)
  if (!job || job.user_id !== actorId || job.status !== 'queued') raise(SqlState.forbidden, 'schedule_engine_job_not_cancellable')
  updateScheduleEngineJob(ctx, job.id, {
    status: 'cancelled', cancelled_at: ctx.now, worker_id: null, claimed_at: null, processing_started_at: null,
    heartbeat_at: null, completed_at: null, failed_at: null, error_message: null,
    notification_status: job.email_notification === 1 ? 'pending' : 'not_requested',
  })
}

/** `private.get_my_latest_schedule_engine_job()`: the caller's newest request, or null. */
export function getMyLatestScheduleEngineJob(ctx: Ctx): JsonObject | null {
  const actorId = requireActiveUser(ctx)
  const job = ctx.db.get<ScheduleEngineJobRow>(
    'SELECT * FROM schedule_engine_jobs WHERE user_id = ? ORDER BY created_at DESC, id DESC LIMIT 1',
    actorId,
  )
  return job ? scheduleEngineJobPayload(ctx, job, false) : null
}

/** `private.list_my_schedule_engine_jobs(p_limit)`: the caller's requests, newest first (1 to 100, default 25). */
export function listMyScheduleEngineJobs(ctx: Ctx, limit: number | null): JsonObject[] {
  const actorId = requireActiveUser(ctx)
  return ctx.db.all<ScheduleEngineJobRow>(
    'SELECT * FROM schedule_engine_jobs WHERE user_id = ? ORDER BY created_at DESC, id DESC LIMIT ?',
    actorId, clampLimit(limit, 25, 100),
  ).map((job) => scheduleEngineJobPayload(ctx, job, false))
}

// ------------------------------------------------------------ administration

/**
 * `private.admin_list_schedule_engine_jobs(p_limit)`: the queued jobs first,
 * then the oldest others (1 to 250, default 100), shown newest first with
 * worker details.
 */
export function adminListScheduleEngineJobs(ctx: Ctx, limit: number | null): JsonObject[] {
  requireAdmin(ctx)
  const selected = ctx.db.all<ScheduleEngineJobRow>(
    `SELECT * FROM schedule_engine_jobs ORDER BY (status = 'queued') DESC, created_at, id LIMIT ?`,
    clampLimit(limit, 100, 250),
  )
  selected.sort((left, right) => (left.created_at === right.created_at
    ? (left.id < right.id ? 1 : left.id > right.id ? -1 : 0)
    : left.created_at < right.created_at ? 1 : -1))
  return selected.map((job) => scheduleEngineJobPayload(ctx, job, true))
}

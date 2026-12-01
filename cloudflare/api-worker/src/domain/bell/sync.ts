import type { Ctx } from '../../core/context'
import { ApiError, raise, SqlState } from '../../core/errors'
import { isAdmin } from '../../core/guards'
import { charLength, pgLower, pgUpper, trimSpaces } from '../../core/normalize'
import { bool, toJson } from '../../core/values'
import { addDays, addToTimeOfDay, localDate, timeToMs, toLocalDateTime, type LocalDateTime } from './localTime'
import { castBoolean, castDate, jsonbTextLength, jsonbTypeof, jsonField, leftChars } from './pgText'
import { getSchoolYearSettings, type SchoolYearSettingsRow } from './schoolYear'

/**
 * Bookkeeping for the newsletter sync (`bell-schedule-sync`): deciding when
 * the daily run is due, claiming a run, and recording its outcome, which
 * applies the extracted day assignments to `school_day_assignments`.
 */

/** How long after `sync_time` the scheduled run may still start. */
const SYNC_WINDOW_SECONDS = 5 * 60

/**
 * `not settings.sync_enabled or local_now::time < settings.sync_time or
 * local_now::time >= settings.sync_time + interval '5 minutes'`, negated.
 * `time + interval` wraps at midnight, so a `sync_time` after 23:55 never opens.
 */
function syncWindowOpen(settings: Pick<SchoolYearSettingsRow, 'sync_enabled' | 'sync_time'>, localNow: LocalDateTime): boolean {
  if (bool(settings.sync_enabled) !== true) return false
  const start = timeToMs(settings.sync_time)
  const end = addToTimeOfDay(start, SYNC_WINDOW_SECONDS)
  return !(localNow.msOfDay < start) && !(localNow.msOfDay >= end)
}

/** The scheduled-sync due rule of `private.invoke_due_bell_schedule_sync`, for given settings at an instant. */
export function bellScheduleSyncDueAt(
  settings: Pick<SchoolYearSettingsRow, 'sync_enabled' | 'sync_time' | 'last_scheduled_claim_date'>,
  nowIso: string,
): boolean {
  const localNow = toLocalDateTime(nowIso)
  return syncWindowOpen(settings, localNow) && settings.last_scheduled_claim_date !== localNow.date
}

/**
 * Is the daily newsletter sync due now? Port of the decision in
 * `private.invoke_due_bell_schedule_sync()`, which pg_cron ran every minute:
 * due when sync is enabled, the school-local time is within five minutes
 * after `sync_time`, and no scheduled run was claimed for today's local date.
 *
 * When due, the original read the project URL and a shared sync token from
 * `vault.decrypted_secrets` and called the `bell-schedule-sync` Edge
 * Function with `net.http_post` (header `x-bell-schedule-sync-token`, body
 * `{"trigger":"scheduled"}`), returning the request id (NULL when not due or
 * when a secret was missing). The Worker's cron handler instead runs the sync
 * in-process when this returns true; the claim
 * (`service_claim_bell_schedule_sync`) re-checks the same rule atomically.
 */
export function isBellScheduleSyncDue(ctx: Ctx): boolean {
  return bellScheduleSyncDueAt(getSchoolYearSettings(ctx), ctx.clock())
}

// ------------------------------------------------------------ claim

export type SyncClaim =
  | { claimed: false; reason: 'not_due' | 'already_claimed' }
  | {
    claimed: true
    run_id: string
    model_id: string | null
    preview: boolean | null
    school_timezone: string
    school_year_start: string
    school_year_end: string
    newsletter_document_url: string
  }

/**
 * `private.service_claim_bell_schedule_sync(actor_id, requested_trigger, preview_only)`:
 * opens a `running` sync run. A scheduled claim succeeds at most once per
 * school-local date (tracked by `last_scheduled_claim_date` and the unique
 * index `bell_schedule_one_scheduled_claim_per_day_idx`); a manual claim
 * needs an administrator. There is no lease: a run stays `running` until it
 * is finished, and other claims are not blocked by it.
 */
export function serviceClaimBellScheduleSync(ctx: Ctx, actorId: string | null, requestedTrigger: string | null, previewOnly: boolean | null): SyncClaim {
  const localNow = toLocalDateTime(ctx.clock())
  // NULL comparisons are NULL in the original, so a NULL trigger passes these checks.
  if (requestedTrigger !== null && requestedTrigger !== 'scheduled' && requestedTrigger !== 'manual') {
    raise(SqlState.invalidParameter, 'invalid_sync_trigger')
  }
  if (requestedTrigger === 'manual' && !isAdmin(ctx, actorId)) raise(SqlState.forbidden, 'administrator_access_required')
  if (requestedTrigger === 'scheduled' && actorId !== null) raise(SqlState.invalidParameter, 'scheduled_sync_actor_must_be_empty')

  const settings = getSchoolYearSettings(ctx)
  if (requestedTrigger === 'scheduled') {
    if (!syncWindowOpen(settings, localNow)) return { claimed: false, reason: 'not_due' }
    if (settings.last_scheduled_claim_date === localNow.date) return { claimed: false, reason: 'already_claimed' }
  }
  const runTrigger = previewOnly === true ? 'preview' : requestedTrigger
  const claimedSchoolDate = requestedTrigger === 'scheduled' ? localNow.date : null
  // The original caught the unique violation of `bell_schedule_one_scheduled_claim_per_day_idx`
  // and returned `already_claimed`, rolling back the `last_scheduled_claim_date` update with it.
  if (runTrigger === 'scheduled' && ctx.db.get(
    `SELECT 1 FROM bell_schedule_sync_runs WHERE trigger_type = 'scheduled' AND claimed_school_date = ?`, claimedSchoolDate,
  )) {
    return { claimed: false, reason: 'already_claimed' }
  }
  if (requestedTrigger === 'scheduled') {
    ctx.db.run('UPDATE school_year_settings SET last_scheduled_claim_date = ? WHERE singleton = 1', localNow.date)
  }
  const modelId = ctx.db.value<string>('SELECT active_model_id FROM schedule_import_settings WHERE singleton = 1') ?? null
  if (runTrigger === null) {
    raise(SqlState.notNull, 'null value in column "trigger_type" of relation "bell_schedule_sync_runs" violates not-null constraint')
  }
  const runId = ctx.newId()
  ctx.db.run(
    `INSERT INTO bell_schedule_sync_runs (id, trigger_type, status, actor_id, claimed_school_date, model_id, created_at)
     VALUES (?, ?, 'running', ?, ?, ?, ?)`,
    runId, runTrigger, actorId, claimedSchoolDate, modelId, ctx.clock(),
  )
  return {
    claimed: true,
    run_id: runId,
    model_id: modelId,
    preview: previewOnly,
    school_timezone: settings.school_timezone,
    school_year_start: settings.school_year_start,
    school_year_end: settings.school_year_end,
    newsletter_document_url: settings.newsletter_document_url,
  }
}

// ------------------------------------------------------------ finish

interface SyncRunRow {
  id: string
  trigger_type: string
  status: string
  actor_id: string | null
}

const FINISH_STATUSES = ['previewed', 'succeeded', 'skipped', 'failed']
const ACTIVITY_PERIOD_EVIDENCE = /(?<![\p{L}\p{N}_])activity\s+period(?![\p{L}\p{N}_])/iu
const KEEP_RUNS = 100

export interface SyncFinish {
  run_id: string
  status: string
  applied_dates: unknown[]
  skipped_dates: unknown[]
}

interface ApplyState {
  run: SyncRunRow
  settings: SchoolYearSettingsRow
  localToday: string
  applied: unknown[]
  skipped: unknown[]
  evidence: unknown[]
}

/** `raise exception '<message>'` without an errcode (P0001). */
function itemError(message: string): never {
  raise(SqlState.raised, message)
}

/**
 * One element of the validated extraction, inside its own
 * `begin ... exception when others` block. A failure rolls back this item's
 * writes and records the error as a skip; entries already appended to the
 * applied/skipped lists stay, because PL/pgSQL variables are not rolled back.
 */
function applySyncItem(ctx: Ctx, state: ApplyState, item: unknown): void {
  try {
    ctx.savepoint(() => {
      const dateText = jsonField(item, 'date')
      const targetDate = dateText === null ? null : castDate(dateText, ctx.now)
      const targetCampus = pgUpper(trimSpaces(jsonField(item, 'campus') ?? 'BOTH'))
      const targetDayType = pgUpper(trimSpaces(jsonField(item, 'day_type') ?? '')) || null
      const noSchoolText = jsonField(item, 'no_school')
      const targetNoSchool = noSchoolText === null ? false : castBoolean(noSchoolText)
      const targetScheduleKey = pgLower(trimSpaces(jsonField(item, 'schedule_key') ?? 'regular'))
      const targetEvidence = leftChars(trimSpaces(jsonField(item, 'evidence') ?? ''), 500)

      if (targetDate !== null && (
        targetDate < state.settings.school_year_start || targetDate > state.settings.school_year_end
        || targetDate < addDays(state.localToday, -14) || targetDate > addDays(state.localToday, 35)
      )) {
        itemError('sync_date_out_of_bounds')
      }
      if (!['BOTH', 'NAI', 'NASH'].includes(targetCampus)) itemError('invalid_sync_campus')
      if (targetDayType !== null && targetDayType !== 'A' && targetDayType !== 'B') itemError('invalid_sync_day_type')
      if (targetEvidence === '') itemError('sync_evidence_required')
      if (targetScheduleKey === 'activity_1' && !ACTIVITY_PERIOD_EVIDENCE.test(targetEvidence)) itemError('activity_period_evidence_required')

      let schedule: { id: string; campus_scope: string } | undefined
      if (!targetNoSchool) {
        schedule = ctx.db.get<{ id: string; campus_scope: string }>(
          'SELECT id, campus_scope FROM bell_schedule_definitions WHERE schedule_key = ? AND archived_at IS NULL', targetScheduleKey,
        )
        if (!schedule) itemError('unknown_sync_schedule_key')
      }

      for (const campus of targetCampus === 'BOTH' ? ['NAI', 'NASH'] : [targetCampus]) {
        if (schedule && schedule.campus_scope !== 'BOTH' && schedule.campus_scope !== campus) {
          state.skipped.push({ date: targetDate, campus, reason: 'campus_mismatch' })
          continue
        }
        if (targetDate !== null && ctx.db.get(
          'SELECT 1 FROM school_day_assignments WHERE school_date = ? AND campus = ? AND manual_locked = 1', targetDate, campus,
        )) {
          state.skipped.push({ date: targetDate, campus, reason: 'manual_override' })
          continue
        }
        if (targetDate === null) {
          raise(SqlState.notNull, 'null value in column "school_date" of relation "school_day_assignments" violates not-null constraint')
        }
        const now = ctx.clock()
        ctx.db.run(
          `INSERT INTO school_day_assignments
             (school_date, campus, day_type, no_school, schedule_id, source, manual_locked, evidence, sync_run_id, updated_by, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, 'ai', 0, ?, ?, ?, ?, ?)
           ON CONFLICT (school_date, campus) DO UPDATE
           SET day_type = excluded.day_type, no_school = excluded.no_school, schedule_id = excluded.schedule_id, source = 'ai',
               manual_locked = 0, evidence = excluded.evidence, sync_run_id = excluded.sync_run_id, updated_by = excluded.updated_by,
               updated_at = excluded.updated_at
           WHERE school_day_assignments.manual_locked = 0`,
          targetDate, campus, targetDayType, targetNoSchool, schedule?.id ?? null, targetEvidence, state.run.id, state.run.actor_id, now, now,
        )
        state.applied.push({ date: targetDate, campus })
      }
      state.evidence.push({ date: targetDate, evidence: targetEvidence })
    })
  } catch (error) {
    if (!(error instanceof ApiError)) throw error
    state.skipped.push({ date: jsonField(item, 'date'), campus: jsonField(item, 'campus'), reason: error.message })
  }
}

/**
 * `private.service_finish_bell_schedule_sync(...)`: closes a `running` run
 * exactly once. A successful extraction whose source hash matches an earlier
 * successful run becomes `skipped` (idempotent re-runs); otherwise a
 * non-preview success applies each extracted day, never overwriting a
 * manually locked day. Keeps the newest 100 runs.
 */
export function serviceFinishBellScheduleSync(
  ctx: Ctx,
  runId: string | null,
  nextStatus: string | null,
  nextSourceHash: string | null,
  nextSourceSection: string | null,
  nextRawJson: unknown,
  nextValidated: unknown,
  nextError: string | null,
  nextTimingMs: number | null,
): SyncFinish {
  const localToday = localDate(ctx.clock())
  const run = runId === null ? undefined : ctx.db.get<SyncRunRow>(
    'SELECT id, trigger_type, status, actor_id FROM bell_schedule_sync_runs WHERE id = ?', runId,
  )
  if (!run) raise(SqlState.notFound, 'bell_schedule_sync_run_not_found')
  if (run.status !== 'running') raise(SqlState.unique, 'bell_schedule_sync_run_already_finished')
  if (nextStatus !== null && !FINISH_STATUSES.includes(nextStatus)) raise(SqlState.invalidParameter, 'invalid_sync_run_status')
  if (nextTimingMs !== null && (nextTimingMs < 0 || nextTimingMs > 300000)) raise(SqlState.invalidParameter, 'invalid_sync_run_timing')
  if (charLength(nextSourceSection ?? '') > 50000 || jsonbTextLength(nextRawJson) > 150000 || charLength(nextError ?? '') > 2000) {
    raise(SqlState.invalidParameter, 'sync_run_payload_too_large')
  }
  // `jsonb_typeof(next_validated) <> 'array' or ...` is NULL for a NULL extraction, which therefore passes as empty.
  const validatedType = jsonbTypeof(nextValidated)
  if ((nextStatus === 'previewed' || nextStatus === 'succeeded') && validatedType !== null
    && (validatedType !== 'array' || (nextValidated as unknown[]).length > 30)) {
    raise(SqlState.invalidParameter, 'invalid_sync_extraction')
  }
  const items = Array.isArray(nextValidated) ? nextValidated : []
  const state: ApplyState = { run, settings: getSchoolYearSettings(ctx), localToday, applied: [], skipped: [], evidence: [] }

  let status = nextStatus
  if (status === 'succeeded' && nextSourceHash !== null && ctx.db.get(
    `SELECT 1 FROM bell_schedule_sync_runs WHERE id <> ? AND status = 'succeeded' AND source_hash = ?`, run.id, nextSourceHash,
  )) {
    status = 'skipped'
    state.skipped = [{ reason: 'unchanged_source' }]
  } else if (status === 'succeeded' && run.trigger_type !== 'preview') {
    for (const item of items) applySyncItem(ctx, state, item)
  } else if (status === 'previewed') {
    for (const item of items) {
      state.evidence.push({ date: jsonField(item, 'date'), evidence: leftChars(jsonField(item, 'evidence') ?? '', 500) })
    }
  }

  if (status === null) {
    raise(SqlState.notNull, 'null value in column "status" of relation "bell_schedule_sync_runs" violates not-null constraint')
  }
  ctx.db.run(
    `UPDATE bell_schedule_sync_runs
     SET status = ?, source_hash = ?, source_section = ?, raw_gemini_json = ?, validated_extraction = ?, evidence = ?,
         applied_dates = ?, skipped_dates = ?, error_message = ?, timing_ms = ?, completed_at = ?
     WHERE id = ?`,
    status, nextSourceHash === null ? null : leftChars(nextSourceHash, 128), nextSourceSection, toJson(nextRawJson), toJson(nextValidated),
    JSON.stringify(state.evidence), JSON.stringify(state.applied), JSON.stringify(state.skipped),
    nextError === null ? null : leftChars(nextError, 2000), nextTimingMs, ctx.clock(), run.id,
  )
  ctx.db.run(
    `DELETE FROM bell_schedule_sync_runs
     WHERE id IN (SELECT id FROM bell_schedule_sync_runs ORDER BY created_at DESC LIMIT -1 OFFSET ${KEEP_RUNS})`,
  )
  return { run_id: run.id, status, applied_dates: state.applied, skipped_dates: state.skipped }
}

import { addSeconds, SECONDS, type Ctx } from '../../core/context'
import { raise, SqlState } from '../../core/errors'
import { writeAudit } from '../../core/eventLog'
import { requireAdmin } from '../../core/guards'
import { bool, toInt } from '../../core/values'
import { Roles, type RpcModule } from '../../rpc/registry'

/**
 * Site settings: the timed club invitation, the homepage layout, and the
 * homepage social-proof statistic. Each lives in a one-row table
 * (`singleton = 1`). `private.guest_access_settings` no longer exists (it was
 * dropped by `20260718003558_revert_admin_guest_exploration_toggle`) and no
 * function reads it.
 */

// ------------------------------------------------------------ club invitation

interface ClubPromptRow {
  singleton: number
  enabled: number
  delay_seconds: number
  updated_by: string | null
  updated_at: string
  why_scheduleshare_enabled: number
}

function getClubPromptRow(ctx: Ctx): ClubPromptRow | undefined {
  return ctx.db.get<ClubPromptRow>('SELECT * FROM club_prompt_settings WHERE singleton = 1')
}

/** `to_jsonb(settings)` of a `club_prompt_settings` row. */
function clubPromptJson(row: ClubPromptRow | undefined): Record<string, unknown> | null {
  if (!row) return null
  return {
    singleton: true,
    enabled: bool(row.enabled),
    delay_seconds: row.delay_seconds,
    updated_by: row.updated_by,
    updated_at: row.updated_at,
    why_scheduleshare_enabled: bool(row.why_scheduleshare_enabled),
  }
}

/** `private.get_club_prompt_settings()`: zero or one row. */
export function getClubPromptSettings(ctx: Ctx): { enabled: boolean; delay_seconds: number }[] {
  const row = getClubPromptRow(ctx)
  return row ? [{ enabled: bool(row.enabled) === true, delay_seconds: row.delay_seconds }] : []
}

/** `private.admin_get_club_prompt_settings()`. */
export function adminGetClubPromptSettings(ctx: Ctx): { enabled: boolean; delay_seconds: number; why_scheduleshare_enabled: boolean; updated_at: string }[] {
  requireAdmin(ctx)
  const row = getClubPromptRow(ctx)
  if (!row) return []
  return [{
    enabled: bool(row.enabled) === true,
    delay_seconds: row.delay_seconds,
    why_scheduleshare_enabled: bool(row.why_scheduleshare_enabled) === true,
    updated_at: row.updated_at,
  }]
}

/** `private.admin_update_club_prompt_settings(...)`: audited as `club_prompt_settings_changed`. */
export function adminUpdateClubPromptSettings(ctx: Ctx, nextEnabled: boolean | null, nextDelaySeconds: number | null, nextWhyEnabled: boolean | null): void {
  const actorId = requireAdmin(ctx)
  if (nextDelaySeconds === null || nextDelaySeconds < 30 || nextDelaySeconds > 3600) raise(SqlState.invalidParameter, 'invalid_club_prompt_delay')
  if (nextWhyEnabled === null) raise(SqlState.invalidParameter, 'invalid_why_scheduleshare_visibility')
  const before = clubPromptJson(getClubPromptRow(ctx))
  ctx.db.run(
    `UPDATE club_prompt_settings SET enabled = ?, delay_seconds = ?, why_scheduleshare_enabled = ?, updated_by = ?, updated_at = ?
     WHERE singleton = 1`,
    toInt(nextEnabled), nextDelaySeconds, toInt(nextWhyEnabled), actorId, ctx.now,
  )
  const after = clubPromptJson(getClubPromptRow(ctx))
  writeAudit(ctx, {
    actorId, action: 'club_prompt_settings_changed', targetType: 'homepage_settings', targetId: 'club-prompt',
    before, after, reason: 'Updated the club invitation and Why ScheduleShare page visibility settings',
  })
}

// ------------------------------------------------------------ homepage layout

const HOMEPAGE_LAYOUTS = ['balanced', 'bell_schedule']

interface HomepageLayoutRow {
  singleton: number
  layout: string
  updated_by: string | null
  updated_at: string
}

function getHomepageLayoutRow(ctx: Ctx): HomepageLayoutRow | undefined {
  return ctx.db.get<HomepageLayoutRow>('SELECT * FROM homepage_layout_settings WHERE singleton = 1')
}

function homepageLayoutJson(row: HomepageLayoutRow | undefined): Record<string, unknown> | null {
  if (!row) return null
  return { singleton: true, layout: row.layout, updated_by: row.updated_by, updated_at: row.updated_at }
}

/** `public.get_homepage_layout()`: the administrator-selected homepage, `balanced` by default. */
export function getHomepageLayout(ctx: Ctx): string {
  return getHomepageLayoutRow(ctx)?.layout ?? 'balanced'
}

/** `private.admin_get_homepage_layout()`. */
export function adminGetHomepageLayout(ctx: Ctx): { layout: string; updated_at: string }[] {
  requireAdmin(ctx)
  const row = getHomepageLayoutRow(ctx)
  return row ? [{ layout: row.layout, updated_at: row.updated_at }] : []
}

/** `private.admin_update_homepage_layout(next_layout)`: upserts the row, audited as `homepage_layout_changed`. */
export function adminUpdateHomepageLayout(ctx: Ctx, nextLayout: string | null): void {
  const actorId = requireAdmin(ctx)
  if (nextLayout === null || !HOMEPAGE_LAYOUTS.includes(nextLayout)) raise(SqlState.invalidParameter, 'invalid_homepage_layout')
  const before = homepageLayoutJson(getHomepageLayoutRow(ctx))
  ctx.db.run(
    `INSERT INTO homepage_layout_settings (singleton, layout, updated_by, updated_at) VALUES (1, ?, ?, ?)
     ON CONFLICT (singleton) DO UPDATE SET layout = excluded.layout, updated_by = excluded.updated_by, updated_at = excluded.updated_at`,
    nextLayout, actorId, ctx.now,
  )
  const after = homepageLayoutJson(getHomepageLayoutRow(ctx))
  writeAudit(ctx, {
    actorId, action: 'homepage_layout_changed', targetType: 'homepage_settings', targetId: 'homepage-layout',
    before, after, reason: 'Updated the homepage layout from the administrator homepage panel',
  })
}

// ------------------------------------------------------------ homepage statistic

const STATISTIC_KEYS = ['students_joined', 'schedules_uploaded', 'class_connections']
const ACTIVITY_SCOPES = ['total', 'recent']

interface HomepageStatisticRow {
  singleton: number
  shown: number
  statistic_key: string
  minimum_value: number
  activity_scope: string
  updated_by: string | null
  updated_at: string
}

function getHomepageStatisticRow(ctx: Ctx): HomepageStatisticRow | undefined {
  return ctx.db.get<HomepageStatisticRow>('SELECT * FROM homepage_statistic_settings WHERE singleton = 1')
}

function homepageStatisticJson(row: HomepageStatisticRow | undefined): Record<string, unknown> | null {
  if (!row) return null
  return {
    singleton: true,
    shown: bool(row.shown),
    statistic_key: row.statistic_key,
    minimum_value: row.minimum_value,
    activity_scope: row.activity_scope,
    updated_by: row.updated_by,
    updated_at: row.updated_at,
  }
}

export interface HomepageStatistic {
  statistic_key: string
  activity_scope: string
  statistic_value: number
  statistic_label: string
}

/** Active, onboarded students with at least one active enrollment (changed within the window when `recent`). */
function countSchedulesUploaded(ctx: Ctx, total: boolean, recentCutoff: string): number {
  return ctx.db.value<number>(
    `SELECT count(DISTINCT enrollment.student_id)
     FROM class_enrollments enrollment
     JOIN profiles profile ON profile.id = enrollment.student_id
     JOIN account_moderation moderation ON moderation.user_id = profile.id
     WHERE enrollment.active = 1
       AND profile.onboarding_completed = 1
       AND moderation.suspended_at IS NULL
       AND moderation.deleted_at IS NULL
       AND (? = 1 OR max(enrollment.created_at, enrollment.updated_at) >= ?)`,
    total ? 1 : 0, recentCutoff,
  ) ?? 0
}

/**
 * Pairs of active, onboarded students enrolled in the same active class. With
 * `recent`, only pairs where at least one of the two enrollments changed
 * within the window.
 *
 * The original joined the enrollment table to itself, one row per pair. A
 * student has at most one enrollment per class, so a class with n eligible
 * enrollments contributes n(n-1)/2 pairs, and the pairs with a recent change
 * are all pairs minus the pairs where both are older. Counting per class
 * gives the same number without visiting every pair, which matters because
 * signed-out visitors trigger this on the homepage.
 */
function countClassConnections(ctx: Ctx, total: boolean, recentCutoff: string): number {
  return ctx.db.value<number>(
    `SELECT coalesce(sum(members * (members - 1) / 2 - CASE WHEN ? = 1 THEN 0 ELSE older * (older - 1) / 2 END), 0)
     FROM (
       SELECT count(*) AS members, coalesce(sum(enrollment.updated_at < ?), 0) AS older
       FROM class_enrollments enrollment
       JOIN classes class_record ON class_record.id = enrollment.class_id AND class_record.status = 'active'
       JOIN profiles profile ON profile.id = enrollment.student_id
       JOIN account_moderation moderation ON moderation.user_id = profile.id
       WHERE enrollment.active = 1
         AND profile.onboarding_completed = 1
         AND moderation.suspended_at IS NULL
         AND moderation.deleted_at IS NULL
       GROUP BY enrollment.class_id
     )`,
    total ? 1 : 0, recentCutoff,
  ) ?? 0
}

/**
 * `private.get_homepage_statistic()`: the configured aggregate, or no row when
 * it is hidden or below its minimum. Every profile counts as a joined student,
 * matching the administrator Users total.
 */
export function getHomepageStatistic(ctx: Ctx): HomepageStatistic[] {
  const settings = getHomepageStatisticRow(ctx)
  if (!settings || bool(settings.shown) !== true) return []
  const total = settings.activity_scope === 'total'
  const recentCutoff = addSeconds(ctx.now, -30 * SECONDS.day)
  let value: number
  if (settings.statistic_key === 'students_joined') {
    value = ctx.db.value<number>('SELECT count(*) FROM profiles WHERE ? = 1 OR created_at >= ?', total ? 1 : 0, recentCutoff) ?? 0
  } else if (settings.statistic_key === 'schedules_uploaded') {
    value = countSchedulesUploaded(ctx, total, recentCutoff)
  } else {
    value = countClassConnections(ctx, total, recentCutoff)
  }
  if (value < settings.minimum_value) return []
  const label = settings.statistic_key === 'students_joined'
    ? 'NA students joined'
    : settings.statistic_key === 'schedules_uploaded' ? 'schedules uploaded' : 'class connections found'
  return [{ statistic_key: settings.statistic_key, activity_scope: settings.activity_scope, statistic_value: value, statistic_label: label }]
}

/** `private.admin_get_homepage_statistic_settings()`. */
export function adminGetHomepageStatisticSettings(ctx: Ctx): { shown: boolean; statistic_key: string; minimum_value: number; activity_scope: string; updated_at: string }[] {
  requireAdmin(ctx)
  const row = getHomepageStatisticRow(ctx)
  if (!row) return []
  return [{
    shown: bool(row.shown) === true,
    statistic_key: row.statistic_key,
    minimum_value: row.minimum_value,
    activity_scope: row.activity_scope,
    updated_at: row.updated_at,
  }]
}

/**
 * `private.admin_update_homepage_statistic_settings(...)`: audited as
 * `homepage_statistic_settings_changed`. As in the original, a NULL key,
 * scope, or minimum passes the `not in` / range checks (they evaluate to NULL)
 * and is then rejected by the column's NOT NULL constraint.
 */
export function adminUpdateHomepageStatisticSettings(ctx: Ctx, nextShown: boolean | null, nextKey: string | null, nextMinimum: number | null, nextScope: string | null): void {
  const actorId = requireAdmin(ctx)
  if (nextKey !== null && !STATISTIC_KEYS.includes(nextKey)) raise(SqlState.invalidParameter, 'invalid_homepage_statistic')
  if (nextScope !== null && !ACTIVITY_SCOPES.includes(nextScope)) raise(SqlState.invalidParameter, 'invalid_homepage_activity_scope')
  if (nextMinimum !== null && (nextMinimum < 0 || nextMinimum > 1000000000)) raise(SqlState.invalidParameter, 'invalid_homepage_minimum')
  const before = homepageStatisticJson(getHomepageStatisticRow(ctx))
  ctx.db.run(
    `UPDATE homepage_statistic_settings SET shown = ?, statistic_key = ?, minimum_value = ?, activity_scope = ?, updated_by = ?, updated_at = ?
     WHERE singleton = 1`,
    toInt(nextShown), nextKey, nextMinimum, nextScope, actorId, ctx.now,
  )
  const after = homepageStatisticJson(getHomepageStatisticRow(ctx))
  writeAudit(ctx, {
    actorId, action: 'homepage_statistic_settings_changed', targetType: 'homepage_settings', targetId: 'homepage-statistic',
    before, after, reason: 'Updated homepage social-proof settings',
  })
}

// ------------------------------------------------------------ registry

export const rpcs: RpcModule = {
  get_club_prompt_settings: {
    roles: Roles.user,
    handler: (ctx) => getClubPromptSettings(ctx),
  },
  get_homepage_layout: {
    roles: Roles.anonOrUser,
    handler: (ctx) => getHomepageLayout(ctx),
  },
  get_homepage_statistic: {
    roles: Roles.anonOrUser,
    handler: (ctx) => getHomepageStatistic(ctx),
  },
  admin_get_club_prompt_settings: {
    roles: Roles.user,
    handler: (ctx) => adminGetClubPromptSettings(ctx),
  },
  admin_update_club_prompt_settings: {
    roles: Roles.user,
    handler: (ctx, args) => adminUpdateClubPromptSettings(
      ctx,
      args.bool('p_enabled'),
      args.int('p_delay_seconds'),
      args.bool('p_why_scheduleshare_enabled'),
    ),
  },
  admin_get_homepage_layout: {
    roles: Roles.user,
    handler: (ctx) => adminGetHomepageLayout(ctx),
  },
  admin_update_homepage_layout: {
    roles: Roles.user,
    handler: (ctx, args) => adminUpdateHomepageLayout(ctx, args.text('p_layout')),
  },
  admin_get_homepage_statistic_settings: {
    roles: Roles.user,
    handler: (ctx) => adminGetHomepageStatisticSettings(ctx),
  },
  admin_update_homepage_statistic_settings: {
    roles: Roles.user,
    handler: (ctx, args) => adminUpdateHomepageStatisticSettings(
      ctx,
      args.bool('p_shown'),
      args.text('p_statistic_key'),
      args.bigint('p_minimum_value'),
      args.text('p_activity_scope'),
    ),
  },
}

export const internalRpcs: RpcModule = {}

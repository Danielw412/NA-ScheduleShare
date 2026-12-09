import { addSeconds, SECONDS, type Ctx } from '../core/context'
import { writeEventLog } from '../core/eventLog'

/**
 * Keeps this Worker's R2 use inside Cloudflare's free tier, so the R2 bucket
 * never causes a charge. Cloudflare offers no spending cap for R2: usage over
 * the free tier is simply billed. This is the cap.
 *
 * Every R2 operation the Worker performs is reserved here first, in the same
 * single database that serializes all writes, and refused when a limit would
 * be passed (`src/storage/bucket.ts` makes that the only way to reach R2).
 *
 * The free tier (https://developers.cloudflare.com/r2/pricing/), per account
 * and per monthly billing period:
 *   - Class A operations (writes, lists): 1,000,000
 *   - Class B operations (reads, heads): 10,000,000
 *   - Standard storage: 10 GB-month, the average over the period of each day's
 *     peak storage
 *   - Deletes and egress: free
 *   - Infrequent Access storage: no free tier (every write here is Standard)
 *
 * Limits, at half the free tier so the rest of the account keeps headroom:
 *   - Operations are counted per UTC day. A billing period is at most 31 days
 *     and can touch at most 32 UTC days, so a daily limit of half the monthly
 *     allowance divided by 32 keeps any billing period under half, whatever
 *     day it starts on.
 *   - Stored bytes never exceed 5 GB, so no day's peak, and so no period's
 *     average, exceeds 5 GB-month. (10 GB is read as 10^10 bytes, the smaller
 *     of the decimal and binary readings.)
 *
 * Requests that fail at R2 are billed like successful ones, so every
 * attempt is counted, not only successes.
 */

export const R2_FREE_TIER = {
  classAPerMonth: 1_000_000,
  classBPerMonth: 10_000_000,
  storedBytes: 10_000_000_000,
} as const

/** The share of the account's free tier this Worker may use. */
export const R2_SHARE_OF_FREE_TIER = 0.5

/** UTC days a billing period (at most 31 days) can touch. */
export const MAX_DAYS_PER_BILLING_PERIOD = 32

export const R2_LIMITS = {
  classAPerDay: Math.floor((R2_FREE_TIER.classAPerMonth * R2_SHARE_OF_FREE_TIER) / MAX_DAYS_PER_BILLING_PERIOD),
  classBPerDay: Math.floor((R2_FREE_TIER.classBPerMonth * R2_SHARE_OF_FREE_TIER) / MAX_DAYS_PER_BILLING_PERIOD),
  storedBytes: R2_FREE_TIER.storedBytes * R2_SHARE_OF_FREE_TIER,
  /**
   * Profile-picture uploads per account per UTC day, so one account cannot use
   * up the day's writes for everyone.
   */
  uploadsPerAccountPerDay: 20,
} as const

/** Counted on top of each object's size for its key and metadata (R2 bills both). */
export const OBJECT_OVERHEAD_BYTES = 2048

/** Ledger rows younger than this are trusted over a listing, which may have missed a write still in flight. */
const RECONCILE_GRACE_SECONDS = SECONDS.hour

/** Usage rows are kept this long, for reading recent history. */
const USAGE_RETENTION_DAYS = 40

const MAX_KEY_LENGTH = 1024

export type R2Reservation =
  /** One Class B operation: a GetObject or HeadObject. */
  | { kind: 'read' }
  /** One Class A operation: a ListObjects. */
  | { kind: 'list' }
  /** One Class A operation that stores `bytes` at `key` (replacing anything there). `uploader` is the account uploading a profile picture. */
  | { kind: 'write'; key: string; bytes: number; uploader?: string | null }

export type R2Refusal = 'daily_reads' | 'daily_writes' | 'stored_bytes' | 'account_uploads'

export type R2Decision = { ok: true } | { ok: false; reason: R2Refusal }

export interface R2UsageReport {
  day: string
  classA: number
  classB: number
  refused: number
  storedBytes: number
  objects: number
  limits: typeof R2_LIMITS
}

const BUCKET = 'bucket'

function utcDay(ctx: Ctx): string {
  return ctx.now.slice(0, 10)
}

function objectBytes(key: string, size: number): number {
  return size + key.length + OBJECT_OVERHEAD_BYTES
}

function validKey(key: unknown): key is string {
  return typeof key === 'string' && key.length > 0 && key.length <= MAX_KEY_LENGTH
}

function usage(ctx: Ctx, day: string, subject: string): { class_a: number; class_b: number; refused: number } {
  return ctx.db.get<{ class_a: number; class_b: number; refused: number }>(
    'SELECT class_a, class_b, refused FROM _r2_usage WHERE day = ? AND subject = ?', day, subject,
  ) ?? { class_a: 0, class_b: 0, refused: 0 }
}

function addUsage(ctx: Ctx, day: string, subject: string, change: { classA?: number; classB?: number; refused?: number }): void {
  ctx.db.run(
    `INSERT INTO _r2_usage (day, subject, class_a, class_b, refused) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (day, subject) DO UPDATE SET
       class_a = class_a + excluded.class_a, class_b = class_b + excluded.class_b, refused = refused + excluded.refused`,
    day, subject, change.classA ?? 0, change.classB ?? 0, change.refused ?? 0,
  )
}

export function storedBytes(ctx: Ctx): number {
  return ctx.db.value<number>('SELECT coalesce(sum(bytes), 0) FROM _r2_objects') ?? 0
}

export interface ReserveOptions {
  /** False while a data import replaces the activity log: the refusal is still counted, not logged. */
  logRefusals: boolean
}

function refuse(ctx: Ctx, day: string, reason: R2Refusal, options: ReserveOptions): R2Decision {
  const before = usage(ctx, day, BUCKET)
  addUsage(ctx, day, BUCKET, { refused: 1 })
  // The first refusal of a day is recorded where administrators can see it (the activity log).
  if (before.refused === 0 && options.logRefusals) {
    writeEventLog(ctx, {
      category: 'admin', name: 'storage_limit_reached', actorId: null, subjectId: null, targetType: 'storage', targetId: null,
      result: 'refused', metadata: { reason, day },
    })
  }
  return { ok: false, reason }
}

/**
 * Reserves one R2 operation, or refuses it. A reservation is counted whether
 * or not the operation then succeeds, because R2 bills failed requests too.
 */
export function reserveR2(ctx: Ctx, request: R2Reservation, options: ReserveOptions = { logRefusals: true }): R2Decision {
  const day = utcDay(ctx)
  const today = usage(ctx, day, BUCKET)
  if (request.kind === 'read') {
    if (today.class_b + 1 > R2_LIMITS.classBPerDay) return refuse(ctx, day, 'daily_reads', options)
    addUsage(ctx, day, BUCKET, { classB: 1 })
    return { ok: true }
  }
  if (today.class_a + 1 > R2_LIMITS.classAPerDay) return refuse(ctx, day, 'daily_writes', options)
  if (request.kind === 'list') {
    addUsage(ctx, day, BUCKET, { classA: 1 })
    return { ok: true }
  }

  if (!validKey(request.key) || !Number.isSafeInteger(request.bytes) || request.bytes < 0) {
    throw new Error('A write reservation needs a key and a byte count.')
  }
  const uploader = request.uploader ? `uploader:${request.uploader}` : null
  if (uploader && usage(ctx, day, uploader).class_a + 1 > R2_LIMITS.uploadsPerAccountPerDay) return refuse(ctx, day, 'account_uploads', options)
  const replaced = ctx.db.value<number>('SELECT bytes FROM _r2_objects WHERE key = ?', request.key) ?? 0
  const bytes = objectBytes(request.key, request.bytes)
  // A write that replaces an object can only shrink or grow the total by the difference.
  if (storedBytes(ctx) - replaced + bytes > R2_LIMITS.storedBytes) return refuse(ctx, day, 'stored_bytes', options)

  addUsage(ctx, day, BUCKET, { classA: 1 })
  if (uploader) addUsage(ctx, day, uploader, { classA: 1 })
  // Keeps the larger size while a replacement is in flight: either version may be the one stored.
  ctx.db.run(
    `INSERT INTO _r2_objects (key, bytes, recorded_at) VALUES (?, ?, ?)
     ON CONFLICT (key) DO UPDATE SET bytes = max(bytes, excluded.bytes), recorded_at = excluded.recorded_at`,
    request.key, bytes, ctx.now,
  )
  return { ok: true }
}

/** Removes deleted objects from the ledger. Deletes are free and never refused. */
export function forgetR2Objects(ctx: Ctx, keys: string[]): void {
  const valid = keys.filter(validKey)
  if (valid.length === 0) return
  ctx.db.run('DELETE FROM _r2_objects WHERE key IN (SELECT value FROM json_each(?))', JSON.stringify(valid))
}

export interface ListedObject {
  key: string
  size: number
}

/**
 * Brings the ledger in line with one page of a full bucket listing. R2 lists
 * keys in byte order and so does SQLite's TEXT comparison, so a page covers
 * every key after `after` (exclusive; null for the first page) up to
 * `through` (inclusive; null for the last page). Within that range, listed
 * objects get their real sizes and ledger rows with no listed object are
 * dropped, unless they were recorded after `listedAt` minus an hour: such a
 * write may still be on its way to R2 and is kept until the next run.
 */
export function reconcileR2Page(ctx: Ctx, page: ListedObject[], after: string | null, through: string | null, listedAt: string): void {
  const objects = page.filter((object) => validKey(object.key) && Number.isSafeInteger(object.size) && object.size >= 0)
  const trustedBefore = addSeconds(listedAt, -RECONCILE_GRACE_SECONDS)
  ctx.db.run(
    `DELETE FROM _r2_objects
     WHERE (? IS NULL OR key > ?) AND (? IS NULL OR key <= ?)
       AND recorded_at < ?
       AND key NOT IN (SELECT value FROM json_each(?))`,
    after, after, through, through, trustedBefore, JSON.stringify(objects.map((object) => object.key)),
  )
  for (const object of objects) {
    ctx.db.run(
      `INSERT INTO _r2_objects (key, bytes, recorded_at) VALUES (?, ?, ?)
       ON CONFLICT (key) DO UPDATE SET bytes = excluded.bytes WHERE _r2_objects.recorded_at < ?`,
      object.key, objectBytes(object.key, object.size), ctx.now, trustedBefore,
    )
  }
}

/** Drops usage rows older than the retention window. */
export function pruneR2Usage(ctx: Ctx): void {
  ctx.db.run('DELETE FROM _r2_usage WHERE day < ?', addSeconds(ctx.now, -USAGE_RETENTION_DAYS * SECONDS.day).slice(0, 10))
}

export function r2Usage(ctx: Ctx): R2UsageReport {
  const day = utcDay(ctx)
  const today = usage(ctx, day, BUCKET)
  return {
    day,
    classA: today.class_a,
    classB: today.class_b,
    refused: today.refused,
    storedBytes: storedBytes(ctx),
    objects: ctx.db.value<number>('SELECT count(*) FROM _r2_objects') ?? 0,
    limits: R2_LIMITS,
  }
}

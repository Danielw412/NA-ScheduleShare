import { beforeEach, describe, expect, test } from 'vitest'
import { Backend } from '../../src/backend'
import { applyMigrations } from '../../src/db/migrate'
import { migrations } from '../../src/db/migrations'
import {
  MAX_DAYS_PER_BILLING_PERIOD, OBJECT_OVERHEAD_BYTES, R2_FREE_TIER, R2_LIMITS, R2_SHARE_OF_FREE_TIER,
} from '../../src/storage/budget'
import { openNodeDb, type NodeDb } from '../support/nodeDb'

/**
 * The R2 free-tier budget (`src/storage/budget.ts`). New code with no
 * original to compare against: these tests state the guarantee directly.
 */

interface Harness {
  db: NodeDb
  backend: Backend
  /** Moves the database clock to an ISO time. */
  at(iso: string): void
}

function createHarness(): Harness {
  const db = openNodeDb()
  applyMigrations(db, migrations)
  let nowMs = Date.parse('2026-12-01T12:00:00.000Z')
  let last = 0
  const clock = {
    next() {
      last = nowMs > last ? nowMs : last + 1
      return new Date(last).toISOString()
    },
    peek: () => new Date(Math.max(nowMs, last)).toISOString(),
  }
  return {
    db,
    backend: new Backend(db, { hashKey: 'test-hash-key' }, clock),
    at(iso) {
      nowMs = Date.parse(iso)
      last = 0
    },
  }
}

let harness: Harness
beforeEach(() => {
  harness = createHarness()
})

/** Sets today's bucket counters directly, so a test can start next to a limit. */
function setToday(classA: number, classB: number, day = '2026-12-01'): void {
  harness.db.run(
    `INSERT INTO _r2_usage (day, subject, class_a, class_b) VALUES (?, 'bucket', ?, ?)
     ON CONFLICT (day, subject) DO UPDATE SET class_a = excluded.class_a, class_b = excluded.class_b`,
    day, classA, classB,
  )
}

const write = (key: string, bytes: number, uploader?: string) => harness.backend.r2Reserve({ kind: 'write', key, bytes, uploader })

describe('the limits', () => {
  test('keep every possible billing period under half of the free tier', () => {
    // A billing period is at most 31 days, which can touch 32 UTC days.
    expect(MAX_DAYS_PER_BILLING_PERIOD).toBeGreaterThanOrEqual(32)
    expect(R2_LIMITS.classAPerDay * MAX_DAYS_PER_BILLING_PERIOD).toBeLessThanOrEqual(R2_FREE_TIER.classAPerMonth * R2_SHARE_OF_FREE_TIER)
    expect(R2_LIMITS.classBPerDay * MAX_DAYS_PER_BILLING_PERIOD).toBeLessThanOrEqual(R2_FREE_TIER.classBPerMonth * R2_SHARE_OF_FREE_TIER)
    // GB-month is the average of daily peaks, so a peak that never passes the cap bounds every month.
    expect(R2_LIMITS.storedBytes).toBeLessThanOrEqual(R2_FREE_TIER.storedBytes * R2_SHARE_OF_FREE_TIER)
    expect(R2_FREE_TIER).toEqual({ classAPerMonth: 1_000_000, classBPerMonth: 10_000_000, storedBytes: 10_000_000_000 })
    expect(R2_SHARE_OF_FREE_TIER).toBeLessThanOrEqual(0.5)
    // Still far more than the site needs: every student could change their picture several times a day.
    expect(R2_LIMITS.classAPerDay).toBeGreaterThan(10_000)
    expect(R2_LIMITS.classBPerDay).toBeGreaterThan(100_000)
  })
})

describe('reserving operations', () => {
  test('counts reads as Class B and lists and writes as Class A, per UTC day', () => {
    expect(harness.backend.r2Reserve({ kind: 'read' })).toEqual({ ok: true })
    expect(harness.backend.r2Reserve({ kind: 'read' })).toEqual({ ok: true })
    expect(harness.backend.r2Reserve({ kind: 'list' })).toEqual({ ok: true })
    expect(write('a/one', 100)).toEqual({ ok: true })
    expect(harness.backend.r2Usage()).toMatchObject({ day: '2026-12-01', classA: 2, classB: 2, refused: 0, objects: 1 })
    harness.at('2026-12-02T00:00:01.000Z')
    expect(harness.backend.r2Usage()).toMatchObject({ day: '2026-12-02', classA: 0, classB: 0 })
  })

  test('refuses the read after the daily Class B limit and records the first refusal for administrators', () => {
    setToday(0, R2_LIMITS.classBPerDay - 1)
    expect(harness.backend.r2Reserve({ kind: 'read' })).toEqual({ ok: true })
    expect(harness.backend.r2Reserve({ kind: 'read' })).toEqual({ ok: false, reason: 'daily_reads' })
    expect(harness.backend.r2Reserve({ kind: 'read' })).toEqual({ ok: false, reason: 'daily_reads' })
    // Writes have their own allowance.
    expect(harness.backend.r2Reserve({ kind: 'list' })).toEqual({ ok: true })
    expect(harness.backend.r2Usage()).toMatchObject({ classB: R2_LIMITS.classBPerDay, refused: 2 })
    const events = harness.db.all<{ event_type: string; log_category: string; metadata: string }>(
      `SELECT event_type, log_category, metadata FROM event_logs WHERE event_type = 'storage_limit_reached'`,
    )
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({ log_category: 'admin' })
    expect(JSON.parse(events[0].metadata)).toEqual({ reason: 'daily_reads', day: '2026-12-01' })
    // A new day starts with a fresh allowance.
    harness.at('2026-12-02T00:00:00.000Z')
    expect(harness.backend.r2Reserve({ kind: 'read' })).toEqual({ ok: true })
  })

  test('refuses lists and writes after the daily Class A limit, and a refused write is not recorded as stored', () => {
    setToday(R2_LIMITS.classAPerDay - 1, 0)
    expect(write('a/last', 10)).toEqual({ ok: true })
    expect(write('a/over', 10)).toEqual({ ok: false, reason: 'daily_writes' })
    expect(harness.backend.r2Reserve({ kind: 'list' })).toEqual({ ok: false, reason: 'daily_writes' })
    expect(harness.backend.r2Reserve({ kind: 'read' })).toEqual({ ok: true })
    expect(harness.db.all('SELECT key FROM _r2_objects ORDER BY key')).toEqual([{ key: 'a/last' }])
  })

  test('refuses a write that would take stored bytes past the cap, counting a replacement only once', () => {
    const big = R2_LIMITS.storedBytes / 2 - 10_000
    expect(write('big/one', big)).toEqual({ ok: true })
    expect(write('big/two', big)).toEqual({ ok: true })
    expect(harness.backend.r2Usage().storedBytes).toBe(2 * big + 2 * ('big/one'.length + OBJECT_OVERHEAD_BYTES))
    expect(write('small/three', 20_000)).toEqual({ ok: false, reason: 'stored_bytes' })
    // Rewriting an existing key replaces it rather than adding to it.
    expect(write('big/two', big)).toEqual({ ok: true })
    // Deletes free the space.
    harness.backend.r2Forget(['big/one'])
    expect(write('small/three', 20_000)).toEqual({ ok: true })
    // A single object larger than the whole cap is refused.
    expect(write('huge', R2_LIMITS.storedBytes + 1)).toEqual({ ok: false, reason: 'stored_bytes' })
  })

  test('limits picture uploads per account per day', () => {
    for (let index = 0; index < R2_LIMITS.uploadsPerAccountPerDay; index += 1) {
      expect(write(`user-a/pictures/${index}`, 1000, 'user-a')).toEqual({ ok: true })
    }
    expect(write('user-a/pictures/over', 1000, 'user-a')).toEqual({ ok: false, reason: 'account_uploads' })
    expect(write('user-b/pictures/first', 1000, 'user-b')).toEqual({ ok: true })
    // Server writes (cancel markers, previews) have no uploader and only count against the bucket.
    expect(write('user-a/pictures/marker', 0)).toEqual({ ok: true })
    harness.at('2026-12-02T08:00:00.000Z')
    expect(write('user-a/pictures/tomorrow', 1000, 'user-a')).toEqual({ ok: true })
  })

  test('rejects a malformed write reservation', () => {
    expect(() => harness.backend.r2Reserve({ kind: 'write', key: '', bytes: 1 })).toThrow()
    expect(() => harness.backend.r2Reserve({ kind: 'write', key: 'a', bytes: -1 })).toThrow()
    expect(() => harness.backend.r2Reserve({ kind: 'write', key: 'a', bytes: 1.5 })).toThrow()
  })

  test('during a data import, budget calls are accepted and a refusal is counted but not written to the activity log being imported', () => {
    harness.db.run(`CREATE TABLE _import_state (singleton INTEGER PRIMARY KEY CHECK (singleton = 1), import_id TEXT NOT NULL, started_at TEXT NOT NULL) STRICT`)
    harness.db.run(`INSERT INTO _import_state VALUES (1, 'import-test-1', '2026-12-01T00:00:00.000Z')`)
    const before = harness.db.value<number>('SELECT count(*) FROM event_logs')
    setToday(R2_LIMITS.classAPerDay, 0)
    expect(write('user/avatar', 100)).toEqual({ ok: false, reason: 'daily_writes' })
    expect(harness.db.value<number>('SELECT count(*) FROM event_logs')).toBe(before)
    expect(harness.db.value<number>(`SELECT refused FROM _r2_usage WHERE subject = 'bucket'`)).toBe(1)
    expect(harness.backend.r2Reserve({ kind: 'read' })).toEqual({ ok: true })
  })

  test('keeps 40 days of usage history', () => {
    setToday(5, 5, '2026-10-01')
    setToday(5, 5, '2026-11-15')
    harness.backend.r2Usage()
    expect(harness.db.all<{ day: string }>('SELECT day FROM _r2_usage ORDER BY day').map((row) => row.day)).toEqual(['2026-11-15'])
  })
})

describe('reconciling with the bucket listing', () => {
  const ledger = () => harness.db.all<{ key: string; bytes: number }>('SELECT key, bytes FROM _r2_objects ORDER BY key')
  const size = (key: string, bytes: number) => bytes + key.length + OBJECT_OVERHEAD_BYTES

  test('corrects sizes, drops objects that are gone, adds unknown ones, and trusts recent writes', () => {
    write('a/failed-write', 5000)
    write('b/kept', 100)
    write('c/gone', 100)
    harness.at('2026-12-01T14:00:00.000Z')
    write('d/in-flight', 7000)
    const listedAt = harness.backend.r2ReconcileBegin()
    // Page 1 covers keys up to and including 'b/kept'; page 2 the rest of the bucket.
    harness.backend.r2ReconcilePage([{ key: 'b/kept', size: 90 }], null, 'b/kept', listedAt)
    harness.backend.r2ReconcilePage([{ key: 'e/outside', size: 300 }], 'b/kept', null, listedAt)
    expect(ledger()).toEqual([
      { key: 'b/kept', bytes: size('b/kept', 90) },
      { key: 'd/in-flight', bytes: size('d/in-flight', 7000) },
      { key: 'e/outside', bytes: size('e/outside', 300) },
    ])
  })

  test('only touches keys inside the page range', () => {
    write('a/one', 1)
    write('m/two', 1)
    write('z/three', 1)
    harness.at('2026-12-01T18:00:00.000Z')
    const listedAt = harness.backend.r2ReconcileBegin()
    harness.backend.r2ReconcilePage([], 'a/one', 'm/two', listedAt)
    expect(ledger().map((row) => row.key)).toEqual(['a/one', 'z/three'])
  })
})

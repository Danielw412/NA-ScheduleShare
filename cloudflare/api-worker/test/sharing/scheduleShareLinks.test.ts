import { expect, test } from 'vitest'
import { createAuthUser } from '../../src/auth/users'
import { createClock } from '../../src/core/context'
import { applyMigrations } from '../../src/db/migrate'
import { migrations } from '../../src/db/migrations'
import { inTransaction } from '../../src/rpc/execute'
import { insertShareLink, updateShareLink } from '../../src/tables/scheduleShareLinks'
import { openNodeDb } from '../support/nodeDb'

/**
 * Port-only checks of the `capture_share_link_event` branches that no API
 * function reaches (the original frontend never regenerated or revoked a
 * link, and no RPC does). The expected rows follow the trigger body:
 * created on insert, regenerated when the token changes, revoked when
 * `enabled` goes from true to false, nothing otherwise; actor is `auth.uid()`.
 */
test('share link writes log created, regenerated, and revoked events like the original trigger', () => {
  const db = openNodeDb()
  try {
    applyMigrations(db, migrations)
    const runtime = { db, clock: createClock() }
    const ownerId = '00000000-0000-4000-8000-000000000001'
    inTransaction(runtime, { role: 'service', userId: null }, (ctx) => {
      createAuthUser(ctx, { id: ownerId, email: 'owner@example.com', providerName: 'Share Owner', emailVerified: true })
    })
    const owner = { role: 'authenticated' as const, userId: ownerId }

    const created = inTransaction(runtime, owner, (ctx) => insertShareLink(ctx, ownerId))
    expect(created.token).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
    const regenerated = inTransaction(runtime, owner, (ctx) => updateShareLink(ctx, created.id, { token: '99300000-0000-4000-8000-000000000001' }))
    expect(regenerated?.token).toBe('99300000-0000-4000-8000-000000000001')
    // Re-enabling or re-saving an enabled link logs nothing but still bumps updated_at.
    const resaved = inTransaction(runtime, owner, (ctx) => updateShareLink(ctx, created.id, { enabled: true }))
    expect(resaved && resaved.updated_at > created.updated_at).toBe(true)
    inTransaction(runtime, { role: 'service', userId: null }, (ctx) => updateShareLink(ctx, created.id, { enabled: false }))
    inTransaction(runtime, owner, (ctx) => updateShareLink(ctx, created.id, { enabled: true }))
    expect(inTransaction(runtime, owner, (ctx) => updateShareLink(ctx, '00000000-0000-4000-8000-000000000099', { enabled: false }))).toBeUndefined()

    const events = db.all<Record<string, unknown>>(
      `SELECT event_type, log_category, actor_user_id, subject_user_id, target_type, target_id, result, metadata
       FROM event_logs WHERE event_type LIKE 'share_link_%' ORDER BY created_at`,
    )
    const common = { log_category: 'audit', subject_user_id: ownerId, target_type: 'schedule_share_link', target_id: created.id, result: 'succeeded', metadata: '{}' }
    expect(events).toEqual([
      { event_type: 'share_link_created', actor_user_id: ownerId, ...common },
      { event_type: 'share_link_regenerated', actor_user_id: ownerId, ...common },
      { event_type: 'share_link_revoked', actor_user_id: null, ...common },
    ])
  } finally {
    db.close()
  }
})

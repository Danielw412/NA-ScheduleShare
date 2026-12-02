import type { Db } from './types'

export interface Migration {
  /** Stable identifier, also the file name without extension (for example `0002_schema`). */
  id: string
  sql: string
}

/**
 * Applies every migration that has not run yet, in order, each in its own
 * transaction. The Durable Object calls this while it starts, before it
 * serves any request. Applied migrations are never edited: add a new one.
 */
export function applyMigrations(db: Db, migrations: readonly Migration[], now: () => string = () => new Date().toISOString()): string[] {
  db.script(`CREATE TABLE IF NOT EXISTS schema_migrations (
    id TEXT PRIMARY KEY,
    applied_at TEXT NOT NULL
  ) STRICT`)
  const applied = new Set(db.all<{ id: string }>('SELECT id FROM schema_migrations').map((row) => row.id))
  const ids = migrations.map((migration) => migration.id)
  if (new Set(ids).size !== ids.length) throw new Error('Migration ids must be unique.')
  const ran: string[] = []
  for (const migration of migrations) {
    if (applied.has(migration.id)) continue
    db.transaction(() => {
      db.script(migration.sql)
      db.run('INSERT INTO schema_migrations (id, applied_at) VALUES (?, ?)', migration.id, now())
    })
    ran.push(migration.id)
  }
  return ran
}

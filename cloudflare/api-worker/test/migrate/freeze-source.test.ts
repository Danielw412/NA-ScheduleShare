import { readFileSync } from 'node:fs'
import { URL } from 'node:url'
import { PGlite } from '@electric-sql/pglite'
import { expect, it } from 'vitest'

it('freezes source writes and lets the operator undo the freeze on provider-owned tables', async () => {
  const db = await PGlite.create()
  const tables = [
    'public.profiles', 'public.class_enrollments', 'private.settings', 'auth.users',
    'auth.identities', 'auth.sessions', 'auth.refresh_tokens', 'storage.buckets', 'storage.objects',
  ]
  try {
    await db.exec(`
      create role cutover_operator;
      create schema private authorization cutover_operator;
      create schema auth;
      create schema storage;
      grant usage on schema public, private, auth, storage to cutover_operator;
    `)
    for (const table of tables) {
      await db.exec(`create table ${table} (id int); insert into ${table} values (1);
        grant trigger, select on ${table} to cutover_operator;`)
    }

    const freeze = readFileSync(new URL('../../tools/migrate/freeze-source.sql', import.meta.url), 'utf8')
    await db.exec('set role cutover_operator')
    await db.exec(freeze)
    await db.exec('reset role')
    for (const table of tables) {
      const result = await db.query(`select id from ${table}`)
      expect(result.rows).toEqual([{ id: 1 }])
      await expect(db.exec(`delete from ${table} where false`)).rejects.toMatchObject({ code: '55000' })
    }
    for (const sql of ['insert into auth.users values (2)', 'update storage.objects set id = 2', 'truncate public.profiles']) {
      await expect(db.exec(sql)).rejects.toMatchObject({ code: '55000' })
    }

    await db.exec('set role cutover_operator; drop function private.scheduleshare_cutover_write_guard() cascade; reset role;')
    const remaining = await db.query("select tgname from pg_trigger where tgname = 'scheduleshare_cutover_guard'")
    expect(remaining.rows).toEqual([])
    for (const table of tables) await db.exec(`insert into ${table} values (2)`)
  } finally {
    await db.close()
  }
})

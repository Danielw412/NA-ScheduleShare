import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { PGlite } from '@electric-sql/pglite'
import { pg_trgm } from '@electric-sql/pglite/contrib/pg_trgm'
import { pgcrypto } from '@electric-sql/pglite/contrib/pgcrypto'
import { unaccent } from '@electric-sql/pglite/contrib/unaccent'

/**
 * The oracle: the original Supabase backend, running for real.
 *
 * Every migration in `supabase/migrations/` is applied to an in-process
 * Postgres (PGlite) with small stand-ins for the Supabase-managed schemas
 * (`auth`, `storage`, `vault`, `cron`, `net`). Scenario tests run against it
 * to prove that the behaviour they assert is the old backend's behaviour.
 *
 * Remove this file, the oracle half of `scenario.ts`, and the PGlite
 * dependency once `supabase/` is deleted after the production cutover.
 */

const here = dirname(fileURLToPath(import.meta.url))
const repoRoot = join(here, '..', '..', '..', '..')
const migrationsDir = join(repoRoot, 'supabase', 'migrations')
const cacheDir = join(repoRoot, 'node_modules', '.cache', 'api-worker-oracle')
const extensions = { pg_trgm, unaccent, pgcrypto }

const SUPABASE_STUBS = /* sql */ `
create role anon nologin;
create role authenticated nologin;
create role service_role nologin bypassrls;
create role supabase_auth_admin nologin;
create role supabase_storage_admin nologin;
create role authenticator noinherit;
grant anon, authenticated, service_role to authenticator;
create schema if not exists extensions;
create schema if not exists auth;
create schema if not exists storage;
create schema if not exists vault;
create schema if not exists cron;
create schema if not exists net;
grant usage on schema public, extensions, auth, storage to anon, authenticated, service_role;
alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
alter default privileges in schema public grant all on functions to anon, authenticated, service_role;
alter default privileges in schema public grant all on sequences to anon, authenticated, service_role;
create table auth.users (
  id uuid primary key default gen_random_uuid(),
  email text,
  encrypted_password text,
  email_confirmed_at timestamptz,
  raw_user_meta_data jsonb,
  raw_app_meta_data jsonb,
  last_sign_in_at timestamptz,
  created_at timestamptz default now(),
  updated_at timestamptz default now(),
  deleted_at timestamptz,
  banned_until timestamptz,
  is_anonymous boolean default false
);
create table auth.sessions (
  id uuid primary key default gen_random_uuid(),
  user_id uuid references auth.users(id) on delete cascade,
  created_at timestamptz default now(),
  updated_at timestamptz,
  not_after timestamptz
);
create function auth.uid() returns uuid language sql stable as $$
  select coalesce(
    nullif(current_setting('request.jwt.claim.sub', true), ''),
    (nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'sub')
  )::uuid
$$;
create function auth.role() returns text language sql stable as $$
  select coalesce(nullif(current_setting('request.jwt.claim.role', true), ''), 'anon')
$$;
create function auth.jwt() returns jsonb language sql stable as $$
  select coalesce(nullif(current_setting('request.jwt.claims', true), ''), '{}')::jsonb
$$;
create function auth.email() returns text language sql stable as $$
  select nullif(current_setting('request.jwt.claim.email', true), '')
$$;
create table storage.buckets (
  id text primary key, name text, public boolean default false, file_size_limit bigint,
  allowed_mime_types text[], created_at timestamptz default now(), updated_at timestamptz default now()
);
create table storage.objects (
  id uuid primary key default gen_random_uuid(), bucket_id text references storage.buckets(id), name text,
  owner uuid, owner_id text, metadata jsonb, created_at timestamptz default now(), updated_at timestamptz default now()
);
alter table storage.objects enable row level security;
create function storage.foldername(name text) returns text[] language sql immutable as $$
  select (string_to_array(name, '/'))[1:array_length(string_to_array(name, '/'), 1) - 1]
$$;
create table vault.decrypted_secrets (id uuid default gen_random_uuid(), name text, decrypted_secret text);
create table cron.job (jobid bigserial primary key, jobname text unique, schedule text, command text);
create function cron.schedule(job_name text, schedule text, command text) returns bigint language plpgsql as $$
declare created bigint;
begin
  insert into cron.job (jobname, schedule, command) values (job_name, schedule, command)
  on conflict (jobname) do update set schedule = excluded.schedule, command = excluded.command
  returning jobid into created;
  return created;
end $$;
create function cron.unschedule(job_name text) returns boolean language plpgsql as $$
begin delete from cron.job where jobname = job_name; return true; end $$;
create function cron.unschedule(job_id bigint) returns boolean language plpgsql as $$
begin delete from cron.job where jobid = job_id; return true; end $$;
create function net.http_post(url text, body jsonb default '{}'::jsonb, params jsonb default '{}'::jsonb,
  headers jsonb default '{}'::jsonb, timeout_milliseconds int default 5000) returns bigint language sql as $$ select 1::bigint $$;
`

function migrationFiles(): string[] {
  return readdirSync(migrationsDir).filter((name) => name.endsWith('.sql')).sort()
}

function withoutManagedExtensions(sql: string): string {
  return sql
    .replace(/create extension if not exists pg_cron[^;]*;/gi, '')
    .replace(/create extension if not exists pg_net[^;]*;/gi, '')
}

function snapshotPath(): string {
  const hash = createHash('sha256')
  hash.update(SUPABASE_STUBS)
  for (const name of migrationFiles()) {
    hash.update(name)
    hash.update(readFileSync(join(migrationsDir, name)))
  }
  return join(cacheDir, `${hash.digest('hex').slice(0, 24)}.tar`)
}

/** Builds the migrated database once and caches it on disk; later loads take well under a second. */
export async function ensureOracleSnapshot(): Promise<string> {
  const path = snapshotPath()
  if (existsSync(path)) return path
  const db = new PGlite({ extensions })
  await db.exec(SUPABASE_STUBS)
  for (const name of migrationFiles()) {
    try {
      await db.exec(withoutManagedExtensions(readFileSync(join(migrationsDir, name), 'utf8')))
    } catch (error) {
      throw new Error(`Oracle could not apply ${name}: ${error instanceof Error ? error.message : String(error)}`, { cause: error })
    }
  }
  const dump = await db.dumpDataDir('none')
  mkdirSync(cacheDir, { recursive: true })
  writeFileSync(path, Buffer.from(await dump.arrayBuffer()))
  await db.close()
  return path
}

export interface OracleError {
  code: string
  message: string
}

interface FunctionSignature {
  oid: number
  returnsSet: boolean
  returnsVoid: boolean
  args: { name: string; type: string; hasDefault: boolean }[]
}

/** `postgres` is the database owner: no role switch, used only where the original function was unreachable by API roles. */
export type OracleRole = 'anon' | 'authenticated' | 'service_role' | 'postgres'

export class Oracle {
  private signatures = new Map<string, FunctionSignature[]>()

  private constructor(readonly pg: PGlite) {}

  static async open(): Promise<Oracle> {
    const path = await ensureOracleSnapshot()
    const pg = new PGlite({ extensions, loadDataDir: new Blob([readFileSync(path)]) })
    await pg.waitReady
    return new Oracle(pg)
  }

  async close(): Promise<void> {
    await this.pg.close()
  }

  /** Privileged SQL, as the migration owner. */
  async sql<T = Record<string, unknown>>(text: string, params: unknown[] = []): Promise<T[]> {
    const result = await this.pg.query<T>(text, params)
    return result.rows
  }

  private async signaturesFor(name: string): Promise<FunctionSignature[]> {
    const cached = this.signatures.get(name)
    if (cached) return cached
    const rows = await this.sql<{ oid: number; returns_set: boolean; return_type: string; arg_names: string[] | null; arg_types: string[]; default_count: number }>(
      `select p.oid::int as oid, p.proretset as returns_set, p.prorettype::regtype::text as return_type,
              p.proargnames[1:p.pronargs] as arg_names,
              array(select format_type(t, null) from unnest(p.proargtypes::oid[]) t) as arg_types,
              p.pronargdefaults::int as default_count
       from pg_proc p
       where p.pronamespace = 'public'::regnamespace and p.proname = $1 and p.prokind = 'f'`,
      [name],
    )
    const parsed = rows.map((row) => {
      const names = row.arg_names ?? []
      return {
        oid: row.oid,
        returnsSet: row.returns_set,
        returnsVoid: row.return_type === 'void',
        args: row.arg_types.map((type, index) => ({
          name: names[index] ?? `$${index + 1}`,
          type,
          hasDefault: index >= row.arg_types.length - row.default_count,
        })),
      }
    })
    this.signatures.set(name, parsed)
    return parsed
  }

  /**
   * Calls `public.<name>` the way PostgREST did: resolve the overload by
   * parameter names, convert the JSON body to typed arguments, run as the
   * given role with the JWT subject set, and return the result as JSON.
   */
  async rpc(role: OracleRole, userId: string | null, name: string, args: Record<string, unknown> = {}): Promise<unknown> {
    const provided = Object.keys(args)
    const candidates = (await this.signaturesFor(name)).filter((signature) => {
      const declared = new Set(signature.args.map((arg) => arg.name))
      return provided.every((key) => declared.has(key))
        && signature.args.every((arg) => arg.hasDefault || provided.includes(arg.name))
    })
    if (candidates.length === 0) {
      throw Object.assign(new Error(`Could not find the function public.${name} in the schema cache`), { code: 'PGRST202' })
    }
    if (candidates.length > 1) {
      throw Object.assign(new Error(`Could not choose the best candidate function for public.${name}`), { code: 'PGRST203' })
    }
    const signature = candidates[0]
    const used = signature.args.filter((arg) => provided.includes(arg.name))
    const columns = used.map((arg) => `${quoteIdent(arg.name)} ${arg.type}`).join(', ')
    const callArgs = used.map((arg) => `${quoteIdent(arg.name)} => _args.${quoteIdent(arg.name)}`).join(', ')
    const source = used.length > 0
      ? `(select * from json_to_record($1::json) as _(${columns})) _args, lateral public.${quoteIdent(name)}(${callArgs}) _result`
      : `public.${quoteIdent(name)}() _result`
    const select = signature.returnsVoid
      ? `select null::json as result from ${source}`
      : signature.returnsSet
        ? `select coalesce(json_agg(_result), '[]'::json) as result from ${source}`
        : `select to_json(_result) as result from ${source}`
    const claims = JSON.stringify(userId ? { sub: userId, role } : { role })
    // Cached plans carry the privilege checks of whichever role planned them first.
    await this.pg.exec('discard plans')
    await this.pg.exec('begin')
    try {
      await this.pg.query(
        `select set_config('request.jwt.claim.sub', $1, true), set_config('request.jwt.claims', $2, true), set_config('request.jwt.claim.role', $3, true)`,
        [userId ?? '', claims, role],
      )
      if (role !== 'postgres') await this.pg.exec(`set local role ${role}`)
      const result = await this.pg.query<{ result: unknown }>(select, used.length > 0 ? [JSON.stringify(args)] : [])
      await this.pg.exec('commit')
      // A set-returning function always yields one aggregate row; a scalar function yields one row.
      return result.rows.length > 0 ? result.rows[0].result ?? null : null
    } catch (error) {
      await this.pg.exec('rollback')
      throw error
    }
  }

  /** Runs statements as an impersonated role, for the few direct table operations the old frontend performed under RLS. */
  async asRole<T = Record<string, unknown>>(role: OracleRole, userId: string | null, text: string, params: unknown[] = []): Promise<T[]> {
    const claims = JSON.stringify(userId ? { sub: userId, role } : { role })
    await this.pg.exec('discard plans')
    await this.pg.exec('begin')
    try {
      await this.pg.query(
        `select set_config('request.jwt.claim.sub', $1, true), set_config('request.jwt.claims', $2, true), set_config('request.jwt.claim.role', $3, true)`,
        [userId ?? '', claims, role],
      )
      if (role !== 'postgres') await this.pg.exec(`set local role ${role}`)
      const result = await this.pg.query<T>(text, params)
      await this.pg.exec('commit')
      return result.rows
    } catch (error) {
      await this.pg.exec('rollback')
      throw error
    }
  }
}

function quoteIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`
}

export function oracleError(error: unknown): OracleError {
  const record = error as { code?: unknown; message?: unknown }
  return {
    code: typeof record?.code === 'string' ? record.code : 'UNKNOWN',
    message: typeof record?.message === 'string' ? record.message : String(error),
  }
}

# Porting guide: Postgres functions to the Cloudflare backend

This backend replaces Supabase. All data lives in one SQLite-backed Durable
Object; every former Postgres function is a synchronous TypeScript function
that runs inside one transaction. Read this before porting or changing a
function. The accounts domain is the worked example to copy:
`src/domain/accounts/index.ts`, `src/tables/profiles.ts`,
`test/accounts/accounts.test.ts`.

## Layout

| Path | What lives there |
| --- | --- |
| `src/core/` | Context, errors, guards (`requireActiveUser`, `requireAdmin`, ...), event log and audit, rate limit, text normalization, value conversion and the RPC argument reader |
| `src/db/` | The `Db` interface, migration runner, and `migrations/` (SQLite DDL). `SCHEMA_NOTES.md` lists every Postgres constraint and trigger that is not in the SQLite schema and must be enforced in TypeScript |
| `src/tables/<table>.ts` | Write helpers for tables that had triggers. The ported trigger logic lives here |
| `src/domain/<area>/` | The functions of one area. `index.ts` exports `rpcs` (routed over HTTP) and `internalRpcs` (server-only) |
| `test/<area>/*.test.ts` | Scenario tests that run against the original Postgres and the port |

## How a function is ported

1. One TypeScript function per `private.*` function, with the same name in
   camelCase and a comment naming the original. Its first parameter is `ctx`.
   `auth.uid()` is `ctx.userId`, `now()` is `ctx.now` (constant for the whole
   call), `clock_timestamp()` is `ctx.clock()`, `gen_random_uuid()` is
   `ctx.newId()`.
2. The `public.*` wrapper becomes an entry in the domain's `rpcs` map: read
   every parameter with the `Args` reader using the original parameter names
   and defaults, then call the function.
3. Return the JSON that PostgREST returned: an array of row objects for
   `returns table` / `setof`, a bare value for a scalar, `null` for `void`,
   the JSON value for `json`/`jsonb`. Booleans are `true`/`false` (convert
   from 0/1 with `bool()`), JSON and array columns are parsed (`fromJson`).
   Key names and nullability must match the original result columns exactly.
4. Errors keep their SQLSTATE and message byte for byte:
   `raise(SqlState.forbidden, 'active_account_required')`. The frontend
   branches on both.
5. A handler never awaits and never touches anything but `ctx.db`. Throwing
   rolls the whole call back.

## Who may call what

There is no row level security underneath. A table is reachable only through a
registered function, and that function must check the caller itself.

- `roles` on an RPC reproduces the effective Postgres grants. In the original
  database only `authenticated` could use the `private` schema, so a function
  granted to "authenticated + service_role" that was `security invoker` was in
  practice callable by signed-in users only: register it with `Roles.user`.
- `Roles.service` over HTTP is the Schedule Engine laptop worker's key. Only
  the functions that worker calls belong in `rpcs` with `Roles.service`.
  Everything else the original granted to `service_role` (used by Edge
  Functions and cron) goes in `internalRpcs`: the Worker calls it in-process.
- Functions callable by `anon` are the public attack surface. Keep their
  inputs bounded and their outputs exactly as narrow as the original.
  A function the original granted to "anon + service_role" is registered with
  `Roles.anon`: the service key here is the Schedule Engine worker's, which
  has no use for it.
- A session opened by a password-reset link is not a caller at all: `callRpc`
  refuses it (`recovery_session`) and `Backend.access` returns null for it.
  Worker routes must identify callers through one of those two.
- Where this system is deliberately stricter than the original (because it
  replaced Supabase Auth with its own), say so in a comment at the check and
  cover it with a port-only test (`if (backend.kind === 'port')`). Examples:
  elevated access needs a proven email (`src/domain/admin/users.ts`), and
  browsers may not report sign-in outcomes (`src/domain/accounts`).
- Port every authorization check, visibility filter, and field mask from the
  original body and from any RLS policy the old frontend relied on. Never
  accept a user id, role, or access decision from request input.

## Tables with triggers

Postgres triggers do not exist here. For every table that had them, the logic
lives in `src/tables/<table>.ts` and all inserts, updates, and deletes of that
table go through its helpers, from every domain. `SCHEMA_NOTES.md` section (c)
lists the triggers per table and (d) lists cascade paths where Postgres fired
row triggers on cascaded rows.

- BEFORE triggers ran in trigger-name order, before constraints were checked.
  Keep that order: it decides which error a caller sees.
- A bulk `UPDATE ... WHERE` fired row triggers once per row. Select the rows,
  then loop through the helper.
- `DEFERRABLE INITIALLY DEFERRED` constraint triggers ran at commit. Queue the
  same validation with `ctx.atCommit(key, check)`; it runs once after the
  handler finishes and can still roll everything back.
- `begin ... exception when ... then ...` blocks are `ctx.savepoint(() => ...)` inside
  a `try`: when the block throws, its writes, the commit-time checks it queued,
  and its flag changes are undone. Do not call `ctx.db.transaction` in handlers.
- `set_updated_at` triggers are not in the schema. Every UPDATE of a table that
  had one sets `updated_at = ctx.now` explicitly.
- `for update` / advisory locks are unnecessary: calls never interleave.

## NULL follows SQL rules, not JavaScript rules

In PL/pgSQL a condition that evaluates to NULL is not true, so
`if x not in (...) then raise`, `if x <> y then`, and `if not f(x) then` do
not fire when `x` is NULL. A NULL argument therefore often slips past a
validation and fails later, typically on a NOT NULL constraint (23502) or by
matching no row. Trace each NULL argument through the original and reproduce
where it ends up; `x === null || !list.includes(x)` is usually wrong.
Likewise `count(*)`, `coalesce`, `is distinct from`, and aggregates over zero
rows have NULL rules worth checking line by line.

## SQL differences that change results

- Limits of Durable Object SQLite: at most **100 bound parameters** per
  statement, 100 KB per statement, **50 bytes per `LIKE`/`GLOB` pattern**. Pass
  lists as one JSON parameter: `WHERE id IN (SELECT value FROM json_each(?))`.
  The test database enforces the same limits.
- No transaction statements, no `REGEXP`, no `sqlite_version()`.
- `Db.run(...).changes` is the number of rows the statement changed, as
  `GET DIAGNOSTICS ... ROW_COUNT` / `FOUND` reported.
- Handlers are synchronous. An `async` handler is rejected at run time,
  because the transaction would commit before it finished.
- `lower()`, `upper()`, and `LIKE` fold ASCII only. Fold case in TypeScript
  with `pgLower` / `pgUpper` / `normalizeSearch` from `core/normalize.ts` (never
  `String.prototype.toLowerCase`, whose mapping differs from Postgres), and prefer matching/ranking in TypeScript for anything
  that used `pg_trgm` `similarity`.
- Text columns that were enums sort alphabetically, not in enum order. Add an
  explicit `CASE` wherever the original ordered or compared by an enum.
- `NULL` sorts first in SQLite `ASC` (Postgres: last). Write `NULLS LAST` /
  `NULLS FIRST` explicitly whenever a nullable column is ordered.
- Integer division: Postgres `int / int` truncates, and so does SQLite, but
  `numeric` division does not. Check each division.
- Timestamps are ISO-8601 UTC strings with milliseconds
  (`2026-08-01T12:00:00.000Z`); compare them as strings. Intervals are
  `addSeconds(ctx.now, -10 * SECONDS.minute)`. Always write timestamp columns
  explicitly from `ctx.now`; column defaults exist only for fixtures.
- Local dates (the school is in `America/New_York`) must be computed in
  TypeScript with `Intl`, never with SQLite date functions on UTC strings.
- `RETURNING`, `ON CONFLICT`, window functions, CTEs and `json_each` work.
  `DISTINCT ON`, `LATERAL`, `unnest`, array operators and `jsonb_*` builders
  do not: restructure in SQL or build the JSON in TypeScript.
- Row order: if the original had an `ORDER BY`, reproduce it including ties
  (add the primary key as the last key only if the original was deterministic
  some other way). If it had none, do not rely on any order.

## Tests

Every ported function is covered by a scenario in `test/<area>/`. A scenario
runs the same steps against the original SQL (the oracle) and the port, and
fails if the two recordings differ:

```ts
scenario('a classmate can see a shared class', async (backend) => {
  const ada = await backend.user({ privacy: 'classmates' })
  const result = await backend.as(ada).rpc('get_classmates', { p_class_id: classId })
  expect(result).toEqual([...])
  const denied = await backend.anon.rpcError('get_classmates', { p_class_id: classId })
  expect(denied.code).toBe('42501')
})
```

- Source scenarios from `supabase/tests/database/*.test.sql` (pgTAP) for the
  area, then add cases for every error branch and authorization rule.
- Arrange state through the API where possible. For state the API cannot
  reach, use `backend.sql({ pg, sqlite })`; use `backend.inspect(...)` to
  compare table contents across backends.
- If the oracle disagrees with an expectation, the expectation is wrong: the
  oracle is the specification. Fix the port to match, never the oracle.
- `pnpm test:api` runs both backends. `ORACLE=0 pnpm test:api` runs only the
  port for a fast loop. `pnpm api:typecheck` must pass.
- When a function exists only in the port (it replaces direct table access),
  add an adapter in `test/support/oracleAdapters.ts` that performs the
  original table operation, so it is still compared.

# NA ScheduleShare API

The Cloudflare Worker serves the ScheduleShare API. A SQLite-backed Durable Object holds the school database and a separate Durable Object handles media. It replaces the Supabase application services and the old share Worker at cutover.

| Part | What it does |
| --- | --- |
| Worker (`src/index.ts`) | HTTP routing, CORS, rate limits, sign-in with Google, calls to Gemini and Resend, profile pictures, share pages. Stateless. |
| Durable Object `ScheduleShareDatabase` (`src/do/database.ts`) | All data and every business rule. One instance named `primary`; each operation is one synchronous SQLite transaction. |
| Durable Object `ScheduleMedia` (`src/do/media.ts`) | Parses one screenshot upload or renders one cold PNG per instance. Sends requests to Gemini and keeps screenshots in memory. |
| R2 bucket | Profile pictures under each user's prefix and cached share preview images under `share-previews/`. SQLite selects the current picture after its upload completes. |
| Cron Triggers | Bell-schedule sync check (every 5 minutes), daily clean-up. |

The school database uses one instance so validation, authorization, and writes run together in a synchronous SQLite transaction.

Each profile upload asks R2 to create an object at a new key. If a reset or import cancels a pending upload, cleanup writes a zero-byte object at its key. R2 then rejects a late upload at that key. Picture counts exclude these cancellation markers.

## HTTP surface

| Route | Purpose |
| --- | --- |
| `POST /rpc/<name>` | The function API. Body: the function's named parameters (`p_...`). Success: its JSON result. Failure: `{ code, message, details, hint }` with a 4xx status. Names, parameters, results and error codes are the same as the former Postgres functions. |
| `/auth/*` | Sign-up, sign-in, sign-out, password reset, Google sign-in. See `src/routes/auth.ts`. |
| `/avatars/*` | Profile pictures. |
| `/functions/<name>` | Multi-step server routes (the former Edge Functions): `schedule-import`, `bell-schedule-sync`, `delete-account`, `site-reset`. |
| `/share/<token>` and `/share/<token>/image.png` | Public share page and its link-preview image. |
| `/admin/import/*` | One-time data import. Exists only in maintenance mode with the maintenance key. See the cutover runbook linked below. |
| `POST /api/schedule-import` | The retired Moondream importer returns HTTP 410. Current clients use `/functions/schedule-import`. |
| `/health` | Liveness. |
| `GET /health/cutover` | Production release readiness. Returns 503 until the database and picture inventory pass verification. |

Callers are one of three roles: `anon` (no session), `authenticated` (a
session token in `Authorization: Bearer`), or `service` (the Schedule Engine
laptop worker, `X-Service-Key`). There is no row level security underneath:
every function checks its caller itself. The rules for porting a function are
in [PORTING.md](PORTING.md).

## Authentication

Custom, in `src/auth/`. The points that matter when changing it:

- **Passwords never reach the server.** The browser asks for the account's
  salt (`POST /auth/password/params`), computes `bcrypt(password, salt)` and
  sends that key. The server stores only the salt and `SHA-256(key)`. This is
  what keeps sign-in within the Workers Free CPU limit. An unknown address gets
  a stable decoy salt. Consequence: password rules are enforced by the site
  (`src/lib/api/password.ts`), not by this API.
- **Sessions** are opaque bearer tokens, stored only as SHA-256. Idle 30 days,
  absolute 180 days.
- **A reset link** can be redeemed once within an hour. Its restricted session has 30 minutes to set a password.
- **An email address counts as proven** only after a Google sign-in (when
  Google hosts the mailbox) or redemption of a password-reset link. Password sign-up
  does not prove it. The first time an unproven account is proven, it is
  *reclaimed*: its password, sessions, linked Google accounts, share link and
  schedule access (granted and received) are all revoked, because whoever
  created it may not have been the owner. Administrator rights can only be
  used only by proven accounts, including roles imported from the old database.
- **Google sign-in** is an authorization-code flow with PKCE, state, nonce, a
  per-attempt browser cookie, and a single-use exchange code bound to a
  challenge from the site. Results return in the URL fragment.
- **Email addresses** must be plain ASCII (`isSupportedEmail`).

## Workers Free plan

The request router authenticates and delegates work. The browser computes bcrypt. Screenshot parsing, catalogue matching, and cold share PNG rendering run in separate media Durable Objects, each with the documented default 30-second CPU allowance. The importer streams base64 to Gemini in bounded chunks. Public share requests check access before reading a cached PNG from R2. Unavailable shares use a bundled image. [Durable Object limits](https://developers.cloudflare.com/durable-objects/platform/limits/)

The Workers Free request allowance is 100,000 per day. The notification panel refreshes when opened or focused and polls visible tabs every five minutes. The API uses two Cron Triggers. Cloudflare's dashboard reports deployed request counts, CPU time and storage usage. [Worker limits](https://developers.cloudflare.com/workers/platform/limits/)

## Staying on R2's free tier

Cloudflare has no spending cap for R2: use beyond the free tier is billed. The Worker enforces its own cap, and a daily check watches the whole account.

**In the Worker** (`src/storage/`). `storage(env)` is the only way to reach the bucket; a test fails if any other module touches the `AVATARS` binding.

- Every get, list and put is reserved in the database first and refused, without reaching R2, once a limit would be passed. Deletes are free and never refused.
- Limits are half the free tier: 15,625 Class A operations (puts, lists) and 156,250 Class B operations (gets) per UTC day, and 5 GB stored. A billing period touches at most 32 UTC days, so no billing period can use more than half of the 1,000,000 Class A, 10,000,000 Class B or 10 GB-month allowance. Failed requests count, because R2 bills them.
- Each account can upload 20 profile pictures per UTC day.
- Every upload is stored as Standard. Infrequent Access has no free tier.
- Stored bytes come from a ledger recorded before each write and cleared after each delete. A daily cron job reconciles the ledger with a listing of the bucket, at one Class A operation per 1,000 objects.
- At a limit, picture uploads answer 503 `storage_limit` (or 429 `picture_upload_limit` for one account), pictures answer 503 so the site shows initials, and share previews are rendered without being stored. The first refusal of a day appears in the activity log as `storage_limit_reached`. The Worker log has a daily `r2_usage` line.

**Daily account check** (`tools/r2-free-tier-check.ts`, workflow **R2 free-tier check**). Reads Cloudflare's own usage records and fails, so GitHub emails you, when:
- the account's last 31 days of Class A or Class B operations, or its last 30 days of storage, pass half of the free tier;
- any bucket defaults to Infrequent Access;
- the ScheduleShare bucket has a public r2.dev URL or custom domain, which would let reads bypass the Worker;
- the bucket has a lifecycle rule that moves objects out of Standard, or is missing.

The workflow needs a read-only API token as the GitHub `production` environment secret `CLOUDFLARE_R2_MONITOR_TOKEN`, with **Account Analytics: Read** and **Workers R2 Storage: Read** on the production account. It reuses `CLOUDFLARE_ACCOUNT_ID`. Run it locally with `pnpm api:r2-check` after setting `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`.

Keep the bucket private and in Standard storage. Do not add an r2.dev URL, a custom domain, lifecycle rules, event notifications or other R2 buckets to this account without reviewing this section.

## Limits against abuse

- Before any request reaches the database: 3,000 requests a minute per
  connecting address (deliberately generous: a school shares a few addresses)
  and 600 a minute per session token. Configured in `wrangler.toml`.
- Sign-in, sign-up, password reset and token exchange have their own limits in
  `AUTH_POLICY` (`src/auth/store.ts`). Limit subjects are stored only as keyed
  hashes. A client that is already over a limit causes no database writes.
- `MAINTENANCE_MODE = "on"` suspends scheduled work and returns HTTP 503 for application traffic, including public shares and avatars. Health checks, preflight and authenticated import requests stay available.
- Production requires a verified import. The first deployment to serve traffic must use the same `APP_RELEASE` as the verified import. Starting a replacement import closes access until that run also verifies.

## Configuration

Variables are in `wrangler.toml`. Secrets (set with `wrangler secret put`):

| Secret | Used for |
| --- | --- |
| `AUTH_HASH_KEY` | Keyed hashes: rate-limit subjects, decoy salts, the email digest in authentication logs. Long and random. Changing it resets rate limits and changes decoy salts; nothing else depends on it. |
| `SERVICE_API_KEY` | The Schedule Engine laptop worker. |
| `MAINTENANCE_KEY` | Maintenance bypass and the one-time data import. Not the same as `SERVICE_API_KEY` on purpose. |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | Google sign-in. Redirect URI: `https://<api host>/auth/google/callback`. |
| `GEMINI_API_KEY` (optional) | Powers screenshot import and automatic bell-schedule detection. Scheduled detection stays idle when the key is absent. |
| `RESEND_API_KEY` | Password-reset email. Keep click tracking off for the sending domain: reset links carry a secret. |

None of these belong in frontend code or `VITE_*` variables. The site needs
only `VITE_API_URL` (this Worker's public URL).

Screenshot import is paused. Manual class entry and review of previously imported drafts stay available. To reopen uploads, configure the Gemini key, change the production `SCREENSHOT_IMPORT_ENABLED` in `wrangler.toml` to `on`, and deploy the Worker. Confirm a test account can import a sample screenshot before setting the GitHub Pages variable `VITE_SCREENSHOT_IMPORT_ENABLED=on` and deploying Pages. To pause again, deploy the Worker with the flag off, then deploy Pages with its variable off. The API rejects new uploads even from open tabs. Keep the Gemini key if automatic bell detection uses it.

## Layout

```
src/
  index.ts            router, limits, maintenance mode, cron entry
  do/database.ts      school database
  do/media.ts         screenshot imports and uncached preview rendering
  backend.ts          every database operation the Worker can ask for
  auth/               accounts, sessions, passwords, Google, email
  core/               context, errors, guards, text rules, event log
  db/                 SQLite adapter and migrations (schema, seed)
  rpc/                registry, role checks, parameter signatures
  tables/             write helpers for tables that had triggers
  domain/<area>/      the ported functions, by area
  routes/             HTTP routes
  functions/          multi-step routes (former Edge Functions)
  share/              share page and preview image
test/
  support/            the dual-backend scenario harness
  <area>/             scenarios per area
  e2e/                the Worker in real workerd
```

## Tests

```
pnpm api:typecheck
pnpm test:api                      # everything
pnpm exec vitest run --config cloudflare/api-worker/vitest.config.ts cloudflare/api-worker/test/<area>
```

Most tests are *scenarios*: each one runs twice, against the original SQL
(all `supabase/migrations` applied to an in-process Postgres) and against
this port, and the two transcripts must be identical. That is how the port is
shown to behave like the original. Set `ORACLE=0` for a faster port-only run.
Authentication is new code with no original to compare with; its tests state
the intended behaviour directly (`test/auth`). `test/e2e` starts the bundled
Worker in local workerd with a real Durable Object and R2.

`supabase/migrations` therefore remains in the repository as the test oracle
even though nothing is deployed from it.

## Running locally

```
pnpm exec wrangler dev --config cloudflare/api-worker/wrangler.toml --env staging
```

Copy `.dev.vars.example` to `cloudflare/api-worker/.dev.vars.staging` and set local-only values. Point
the site at it with `VITE_API_URL=http://localhost:8787` in `.env.local`.

## Deploying

Deployment and the one-time move of production data are described in
[docs/cloudflare-cutover.md](../../docs/cloudflare-cutover.md). Schema changes
are new numbered files in `src/db/migrations/`; they run when the Durable
Object next starts. Never edit a migration that has been deployed.

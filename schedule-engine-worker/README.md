# Schedule Engine laptop worker

This worker claims Schedule Engine jobs from the ScheduleShare API (`cloudflare/api-worker`), builds a typed prediction input, searches existing sections for up to three valid schedules, and writes the ranked outcome back to the queue.

The engine never creates a section or meeting pattern. It tries direct replacements first, then one collateral course move, then displacement chains in order of the fewest unrelated courses changed. The normal displacement limit is five courses.

## Setup

1. Copy `.env.example` to `.env` in this folder, or export the same values in your shell. The package scripts load that uncommitted file when it exists.
2. Set `SCHEDULESHARE_API_URL` (the API's base URL; HTTPS except for `localhost`) and `SCHEDULESHARE_SERVICE_KEY` (the API's `SERVICE_API_KEY` secret). Never use a `VITE_*` name for the key and never commit it. Optionally set `SCHEDULESHARE_API_TIMEOUT_MS` (default `30000`).
3. Optionally set a stable `SCHEDULE_ENGINE_WORKER_ID` for this laptop.
4. Optionally set `SCHEDULE_ENGINE_MAX_COLLATERAL_CHANGES`. It defaults to `5` and accepts `0` through `20`; increasing it permits a deeper rearrangement search.
5. Copy the SMTP settings the site already sends account email with into `SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURE`, `SMTP_USER`, `SMTP_PASSWORD`, and `SMTP_FROM`. The API does not expose those secrets to this program.
6. Open the web control panel with `pnpm schedule-engine:gui`, then visit `http://127.0.0.1:4174`. It shows queue details, worker state, configured search depth, errors, raw debug data, and controls to process jobs manually or automatically as they arrive. Set `SCHEDULE_ENGINE_AUTO_PROCESS=true` to start the control panel in automatic mode; the on-screen switch can still change it for the current run.

The command-line alternatives remain `pnpm schedule-engine:one` for one job and `pnpm schedule-engine:queue` for the full queue.

The engine entrypoint is `src/prediction-engine.ts`. SMTP delivery is isolated in `src/notifier.ts`; notification failure is recorded without changing a successfully completed prediction job to failed. A request with no legal result is completed with a user-facing explanation and no fake schedule.

## How the worker talks to the API

`src/api-store.ts` calls `POST <SCHEDULESHARE_API_URL>/rpc/<function>` with the JSON object of `p_*` parameters and the key in the `X-Service-Key` header. A success returns the function's JSON result; a failure returns `{ code, message, details, hint }` with a 4xx status, which the store raises with that code and message. Each call times out after `SCHEDULESHARE_API_TIMEOUT_MS`. The functions used are `claim_next_schedule_engine_job`, `get_schedule_engine_worker_input` (which includes the student's email address for the notice), `complete_schedule_engine_job`, `fail_schedule_engine_job`, `record_schedule_engine_notification`, `list_schedule_engine_jobs_for_worker`, and `service_report_app_issue`. Logs and errors never include the key, names, email addresses or schedules.

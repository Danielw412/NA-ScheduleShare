# AGENTS.md

## What this repo is

NA ScheduleShare is a React + TypeScript + Vite frontend on GitHub Pages with a Cloudflare Worker API, a SQLite-backed Durable Object and an R2 bucket. A separate media Durable Object parses screenshots and renders preview images. A separate laptop-run Schedule Engine processes prediction jobs.

Start here instead of scanning the whole repo. For normal changes, find the exact page/component/function/RPC named below, read it plus its direct dependencies and nearby tests, then make the smallest safe patch.

## Fast map: where to change things

### Frontend

- Routes / page wiring: `src/App.tsx`
- Routed screens: `src/pages/`
- Shared UI: `src/components/`
- Schedule editor UI: `src/components/schedule/`
- Navigation, shell, access-request notifications: `src/components/layout/`
- Auth/session/onboarding state: `src/features/auth/AuthProvider.tsx`
- Auth guards/prompts: `src/components/auth/`
- Schedule loading state: `src/hooks/useSchedule.ts`
- Class/course search hooks: `src/hooks/useClassSearch.ts`, `src/hooks/useCourseNameSearch.ts`
- Core schedule/slot/conflict helpers: `src/lib/schedule.ts`
- Shared app/domain types: `src/lib/domain.ts`
- Teacher normalization/validation: `src/lib/teacher.ts`
- Browser reads, writes and RPC calls: `src/lib/api/data.ts`
- API client and browser session handling: `src/lib/api/client.ts`
- Generated Worker bindings: `cloudflare/api-worker/worker-configuration.d.ts`. Regenerate with `pnpm api:types`.
- Brand/site URLs/logo config: `src/config/brand.ts`
- Design system (read before UI work): `docs/design/system.md`
- CSS entry: `src/styles/index.css` → `tokens.css` (light/dark tokens), `base.css`, `components.css` (shared primitives), `shell.css` (sidebar, top bar, tab bar, live bell), `features/<area>.css` (one file per feature area)
- Shared UI primitives: `src/components/ui/` (`PageHeader`, `Dialog`, `SegmentedControl`, `EmptyState`, `Toast`/`useToast`, `BrandMark`)
- Live bell data for the whole app: `src/features/bell/BellScheduleProvider.tsx` (`useBellSchedule`), `src/hooks/useNow.ts`, `src/features/bell/useLivePeriod.ts` (which class is in session now); bell UI in `src/components/bell/`
- Homepage layout setting (admin-selected `balanced` / `bell_schedule`): `src/features/home/useHomepageLayout.ts`, admin control `src/components/admin/HomepageLayoutPanel.tsx`
- Logging, error capture, and issue tracking: `src/lib/observability/` (use `createLogger(scope)`; never log names, emails, schedules, or tokens), error boundaries in `src/components/errors/`, admin triage in `src/components/admin/IssuesPanel.tsx`. Full guide: `docs/observability.md`
- Demo-mode fixtures: `src/lib/demo-data.ts` (local dev runs in demo mode without an API URL; add `?demo=guest` before the `#` to preview the signed-out experience)

### Main pages

- Today (homepage, two admin-selectable layouts): `src/pages/HomePage.tsx`
- Bell schedule (school days ahead, with the student's classes): `src/pages/BellPage.tsx`
- Schedule: `src/pages/SchedulePage.tsx`
- Students/directory: `src/pages/StudentsPage.tsx`
- Student schedule/access: `src/pages/StudentDetailPage.tsx`
- Classes/rosters: `src/pages/ClassesPage.tsx`
- Schedule Engine: `src/pages/ScheduleEnginePage.tsx`
- Profile/privacy: `src/pages/ProfilePage.tsx`
- Admin: `src/pages/AdminPage.tsx` (section navigation, users, reports, classes, catalog, settings) with panels in `src/components/admin/` (bell schedules, homepage layout, issues)
- Reports: `src/pages/ReportPage.tsx`
- Public React share view: `src/pages/SharedSchedulePage.tsx`

### Cloudflare API and database

- Worker router and configuration: `cloudflare/api-worker/src/index.ts`, `cloudflare/api-worker/wrangler.toml`.
- Auth and protected route families: `cloudflare/api-worker/src/auth/`, `cloudflare/api-worker/src/routes/`.
- Durable Object and transaction entry points: `src/do/database.ts`, `src/backend.ts` under the Worker.
- Schema and seed: `cloudflare/api-worker/src/db/migrations/`. Add a numbered migration for a deployed schema.
- Authorization, domain RPCs and integrity rules: `cloudflare/api-worker/src/core/`, `src/domain/`, `src/tables/`.
- Data transfer: `cloudflare/api-worker/tools/migrate/` and `docs/cloudflare-cutover.md`.
- Parity tests apply the original `supabase/migrations/` to embedded Postgres. Preserve that reference.

### Schedule Engine worker

The website only queues/reads jobs. Actual prediction runs in `schedule-engine-worker/` using the Cloudflare service API key on the operator's machine.

- Worker overview/setup: `schedule-engine-worker/README.md`
- Queue lifecycle / processing: `schedule-engine-worker/src/worker.ts`
- Worker RPC adapter: `schedule-engine-worker/src/api-store.ts`
- Core search algorithm: `schedule-engine-worker/src/prediction-engine.ts`
- Final completeness/credit/special-course policy layer: `schedule-engine-worker/src/schedule-policy.ts`
- Shared worker types: `schedule-engine-worker/src/types.ts`
- Email notification: `schedule-engine-worker/src/notifier.ts`
- CLI / local control panel: `schedule-engine-worker/src/cli.ts`, `schedule-engine-worker/src/gui.ts`
- Tests: `schedule-engine-worker/test/`

Frontend Schedule Engine prechecks live in `src/lib/scheduleEngineRules.ts`; worker-side enforcement lives in `schedule-engine-worker/src/schedule-policy.ts`. If changing credit, completeness, Study Hall, Lunch, or replacement rules, inspect and usually update both sides plus their tests.

### Sharing and import

Public HTML and PNGs are served by `cloudflare/api-worker/src/routes/share.ts` and `src/share/`. The database checks share visibility on every request. Screenshot import and bell sync live in `cloudflare/api-worker/src/functions/`.

### Deployment / docs

- Main CI + GitHub Pages deploy: `.github/workflows/deploy.yml`
- Cloudflare worker deploy: `.github/workflows/deploy-worker.yml`
- Operational/design notes: `docs/`
- Root setup/commands/architecture: `README.md`
- `backup/` contains historical text snapshots; do not use or edit them unless explicitly requested.

## How ScheduleShare works

### Schedule data flow

Typical editor flow:

`SchedulePage` -> `useSchedule` / schedule components -> helpers in `src/lib/schedule.ts` -> functions in `src/lib/api/data.ts` -> Worker RPC -> Durable Object authorization and validation.

Important data model:

- `course_names`: approved catalogue entry; `term_policy` defines allowed schedule format.
- `classes`: shared section such as course + teacher + default pattern.
- `class_meeting_slots`: a shared section's default A/B periods.
- `class_enrollments`: a student's membership in a shared section and academic term.
- `class_enrollment_meeting_slots`: that student's actual attendance pattern for the section.

A class is shared data. A student's enrollment/meeting slots are personal schedule data. Removing one enrollment must not delete the shared class.

### Schedule rules that are easy to break

- `course_names.term_policy` is the format authority; do not infer policy only from course text.
- Conflicts are semester-aware and A/B-day-aware.
- A student-specific pattern belongs in `class_enrollment_meeting_slots`, not a duplicate class section.
- Lunch and Study Hall teachers are `N/A` through UI and database paths.
- Full Year Lunch is represented as matching Semester 1 + Semester 2 enrollments at the same period.
- Lunch/Study Hall period/day behavior is intentionally inferred in several flows; preserve it unless the request changes the rule.
- Teacher names are normalized through `src/lib/teacher.ts`; do not add one-off normalization elsewhere.
- Schedule Engine only uses existing sections/patterns. It does not invent new sections.
- Schedule Engine returns at most three ranked schedules, preferring fewer collateral changes, and rejects incomplete or credit-unbalanced results.

### Screenshot import flow

`ScheduleImportDialog` -> `src/lib/scheduleImport.ts` -> Cloudflare `/functions/schedule-import` route -> Gemini -> catalogue/class resolution -> frontend auto-apply or review -> authorized schedule write.

Key files:

- UI: `src/components/schedule/ScheduleImportDialog.tsx`
- Browser preprocessing/review/apply helpers: `src/lib/scheduleImport.ts`
- Server request/provider/catalogue logic: `cloudflare/api-worker/src/functions/scheduleImport/core.ts`
- Function wiring/Durable Object calls: `cloudflare/api-worker/src/functions/scheduleImport/index.ts`

The AI output is untrusted. It must resolve against the approved catalogue and pass normal schedule validation. Guest imports may remain local until account creation; screenshots are request data, not application records.

### Privacy, auth, and admin

Frontend route guards are UI only. Security must remain enforced in Durable Object authorization checks.

When changing schedule visibility, classmates, rosters, access requests, suspension, admin actions, reporting, event logs, or account deletion, trace the whole path:

page/component -> `src/lib/api/data.ts` -> Worker route -> domain RPC and guards -> relevant database test.

Do not trust a browser-supplied user ID, role, admin flag, or access decision.

### Public sharing

Frontend share-link management is in `src/lib/scheduleShare.ts`. Anonymous share HTML/images are served by the Cloudflare Worker using the bounded `get_public_schedule_share` RPC. Privacy-sensitive unavailable states intentionally expose the same generic no-data response and share responses use `no-store`.

## Editing rules

- Prefer exact symbol/text search over repo-wide reading.
- Read the target file, imported domain/helper code, corresponding data/RPC path, and nearby tests only as needed.
- Keep changes narrow; do not refactor unrelated areas while fixing one feature.
- Do not duplicate business rules in a new helper if an existing one in `schedule.ts`, `teacher.ts`, `scheduleEngineRules.ts`, database RPCs, or worker policy already owns it.
- Do not move authorization from the database into React.
- Never expose service API keys, Gemini keys, SMTP credentials, OAuth secrets, or other private secrets in frontend code or `VITE_*` variables.
- Keep the Schedule Engine service key in the API and laptop worker environments.
- Do not weaken schedule privacy, roster visibility, access-request enforcement, suspension checks, share-link privacy, or audit logging.
- Preserve unrelated work.

When adding a failure path that a developer should fix, report it through the observability layer (`createLogger(...).error(message, error)` in the browser, `observeHandler`/`backendIssueReporter` in the Cloudflare Worker, `onFailure` in the Schedule Engine worker). Expected business errors stay inline in the UI.

## Validation

Use the smallest relevant validation, then expand if the change crosses boundaries:

- Docs only: inspect final diff; no tests required.
- Frontend TypeScript/state/forms/routing: `pnpm typecheck` + nearest test file.
- Shared frontend behavior: `pnpm test`.
- Schedule core rules: relevant `src/lib/*.test.ts` plus affected page/component tests.
- Schedule Engine frontend/worker rules: `pnpm typecheck` and `pnpm test:schedule-engine`.
- Active importer: the Worker importer tests under `cloudflare/api-worker/test/functions/scheduleImport/`; also relevant frontend importer tests when browser review/apply behavior changes.
- Cloudflare API: `pnpm api:typecheck` and `pnpm test:api`.
- RPC/schema/privacy/admin changes: `pnpm test:privacy`, plus affected frontend tests.
- Build/env/deploy changes: `pnpm build` and the subsystem typechecks/tests above.

Do not run `pnpm install`, regenerate binding types, reset the database, or run every suite for a simple copy/CSS/docs change.

At the end, report files changed and validation performed.
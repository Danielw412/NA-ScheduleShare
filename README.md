# NA ScheduleShare

NA ScheduleShare is a student-built website for creating semester-aware A/B-day schedules, finding classmates, and securely sharing schedules. It was created by the **NA Computer and AI Club** and is not an official school website.

**Live site:** https://schedule.naclubs.net/

## Main features

### Today and the bell

- A live bell that is always one glance away: the current period, a countdown to the next bell, and progress, in the desktop sidebar and the mobile top bar
- A homepage whose focus administrators choose: a **balanced** layout led by ScheduleShare's features, or a **bell schedule first** layout with the current period, countdown, and the whole day's bells
- A Bell schedule page covering the school days ahead, with each period labeled with the student's own class
- Guests can view either campus's bell schedule (NASH or NAI); signed-in students get the campus that matches their grade
- Light and dark themes that follow the device, with an override in Profile

### Schedule building

- Separate Semester 1 and Semester 2 views, each with A-day and B-day columns
- Support for full-year, semester, A-only, B-only, different-period A/B, variable-credit, and double-period schedules
- Search existing shared class sections or create a missing section from the approved course catalogue
- Student-specific attendance patterns, even when multiple students use the same shared class section
- Independent conflict checks for Semester 1 A, Semester 1 B, Semester 2 A, and Semester 2 B
- One-click schedule clearing with confirmation
- Responsive schedule editing and class-detail sheets that stay inside mobile safe areas

### Important Lunch and Study Hall behavior

Lunch and Study Hall use additional rules that are easy to miss:

- Lunch and Study Hall teachers are always stored as `N/A`. This is enforced in the interface and at the database boundary.
- Search results collapse duplicate Lunch or Study Hall variants into one result per period instead of exposing internal A-day, B-day, or semester variants.
- The period is inferred from the schedule cell the student opened, so the student does not choose it again.
- Semester Lunch is placed on both A and B days in that semester.
- Choosing **Full Year** Lunch creates matching Semester 1 and Semester 2 enrollments at the same period. It is intentionally stored as two semester-specific roster entries rather than one full-year roster entry.
- Study Hall attendance is inferred automatically. A semester Study Hall spans both A and B days; a full-year Study Hall can follow the selected A-day or B-day cell.
- The importer normalizes campus-specific Lunch and Study Hall names, such as NAI and NASH variants, using the student's grade when needed.

### AI screenshot importing

Screenshot uploads are paused for the Cloudflare cutover. Students can add classes manually on the Schedule page. The features below apply when uploads are enabled.

- Import one to three PNG, JPEG, or WebP PowerSchool screenshots, up to 10 MB each
- Add images through file selection, drag-and-drop, or clipboard paste
- Use the Cloudflare `schedule-import` route and Google Gemini to extract classes, semesters, A/B days, periods, and teachers
- Resolve extracted names only against the approved course catalogue; the AI cannot create arbitrary course names
- Automatically apply a clean, conflict-free import and open an editable review when any row is unresolved, incomplete, ambiguous, duplicated, or conflicting
- Retry Gemini once in the same conversation when the first result leaves imported classes unresolved or incomplete, and report the retry only when it actually happened
- Replace the existing schedule atomically after validation so a failed import cannot leave a partially replaced schedule
- Keep uploaded images in request memory only; ScheduleShare does not store the screenshot files

When uploads are enabled, guests can use the importer before creating an account. A clean guest import becomes a local schedule preview, shows only an aggregate count of students who share classes, and remains in the browser during account creation. After onboarding, the draft is saved automatically when the new account does not already have a schedule.

### Students, privacy, and access requests

- A combined Students page for classmates and the full student directory
- Search by student name and filter by grade, course, or teacher
- Show shared class names for classmates without exposing schedules that the viewer cannot access
- Three schedule privacy settings:
  - **Anyone:** any signed-in student can view the schedule
  - **Classmates:** students sharing a class can view the full schedule
  - **Private:** only specifically approved students can view the full schedule, while shared-class status can still be shown
- Directly grant or remove another student's access
- Request access to a private schedule, cancel a pending request, and receive notifications when requests arrive or change status
- Database-enforced privacy for schedule pages, class rosters, directory results, and classmate discovery

### Sharing, profiles, and safety

- Create token-based schedule-share links with native mobile sharing support
- Serve bounded anonymous share pages and 1200 × 630 social preview images through Cloudflare
- Public share previews are available only when the owner's privacy setting permits public sharing; unavailable, private, suspended, disabled, and invalid links return the same generic response
- Disable caching on share responses so privacy changes take effect on the next request
- Sign in with Google or email and password, including email password recovery
- Edit the profile name and privacy setting, upload or remove a profile picture, sign out, or permanently delete the account
- Report suspicious users, inappropriate names, incorrect class information, duplicate classes, or other issues

### Administration

The protected admin dashboard supports:

- User search, grade corrections, suspension, restoration, profile-picture removal, and account deletion
- Report review, assignment, resolution, and dismissal
- Shared class-section editing, archiving, merging, and deletion with conflict protection
- Course catalogue management
- Homepage layout (balanced, or the bell schedule first) and homepage statistic controls
- Gemini importer model, thinking-level, output-limit, progress-duration, and diagnostic controls
- Bell-schedule definitions, custom blocks, date/campus assignments, A/B and no-school overrides, daily Google Docs detection, and extraction history
- Administrator role management
- Super-admin-only event logs, activity summaries, diagnostic cleanup, and protected site-reset tools

Security, audit, import, and admin events are stored through protected database functions. Browser-supplied user IDs or roles are never treated as authority.

### Logging and issue tracking

- Errors from the website, API routes, and the Schedule Engine worker are grouped into issues in a first-party, rate-limited store, with regression detection and 30/90-day retention
- Administrators triage issues (resolve, ignore, reopen, delete), look one up from the error reference a student saw, and can pause new reports
- Pages that crash show a recovery screen with an error reference instead of a blank page; stale tabs after a deploy get a one-tap reload
- Reports never include names, emails, schedules, or tokens; the Sentry-compatible event shape makes enabling Sentry a small change

See [`docs/observability.md`](docs/observability.md).

## Technology

- React 19
- TypeScript 6
- Vite 8
- React Router with a hash router for GitHub Pages compatibility
- Cloudflare Workers for the API, Google sign-in, password recovery via Resend, Gemini screenshot import, bell sync, and public sharing
- A SQLite-backed Durable Object for data, authorization, and atomic schedule changes
- Cloudflare R2 for avatars and rendered share previews
- A laptop-run Schedule Engine for predictions
- GitHub Pages and GitHub Actions

## Project structure

```text
src/pages/                         Routed pages
src/components/                    Reusable interface components
src/components/schedule/           Schedule editor and screenshot import UI
src/components/layout/             Navigation and access-request notifications
src/features/auth/                 Authentication, recovery, profile, and account state
src/hooks/                         Shared React hooks
src/lib/                           Domain logic and Cloudflare API client
src/config/brand.ts                Site name, links, production URL, and logo settings
src/styles/                        Design tokens (light and dark), primitives, shell, and per-feature CSS
docs/design/system.md              Design system: principles, tokens, components, layout
docs/observability.md              Logging, error capture, issue tracking, and enabling Sentry
src/lib/observability/             Browser error capture, breadcrumbs, scrubbing, and transports
cloudflare/api-worker/src/         Worker routes, auth, SQL migrations and domain functions
cloudflare/api-worker/test/        API, privacy, Postgres parity and Workerd integration tests
cloudflare/api-worker/tools/       Source export, conversion and verified import
schedule-engine-worker/            Local prediction worker with service-key API access
supabase/migrations/               Original Postgres schema used by parity tests

docs/                              Deployment and design references
```

See [`AGENTS.md`](AGENTS.md) for concise instructions for coding agents and contributors.

## Local development

Use Node.js 24 and pnpm 11.7.0. Install dependencies with `pnpm install --frozen-lockfile`. To work on the UI with demo data, set `VITE_ENABLE_DEMO_MODE=true` in `.env.local` and run `pnpm dev`.

To use real local accounts and schedules, copy `cloudflare/api-worker/.dev.vars.example` to `cloudflare/api-worker/.dev.vars.staging`, set the local keys, and start `pnpm worker:dev`. Set `VITE_API_URL=http://localhost:8787` in `.env.local` and run `pnpm dev` in a second terminal. Open the local URL printed by Vite. The first database request creates the schema and seeds courses and bell definitions. Sign up to create a local student.

The Worker handles screenshot recognition and newsletter detection with Gemini. Administrators configure the newsletter under **Bell schedules**. [Bell sync setup](docs/bell-schedule-sync-setup.md)

## Common commands

| Command | Purpose |
| --- | --- |
| `pnpm typecheck`, `pnpm lint`, `pnpm test` | Check the frontend, Schedule Engine types, lint rules and frontend tests |
| `pnpm api:typecheck`, `pnpm test:api` | Check the Worker and migration tools, then test database parity, routes and local Workerd |
| `pnpm test:privacy` | Run focused authentication, sharing, administration and schedule-access tests |
| `pnpm test:schedule-engine` | Test the local prediction worker and its API client |
| `pnpm build`, `pnpm preview` | Build and serve the production frontend |
| `pnpm api:types` | Regenerate Worker binding types after a configuration change |

## Data and security model

The main schedule model separates:

- `classes`: shared class sections
- `class_meeting_slots`: a section's default A/B-day and period rows
- `class_enrollments`: each student's membership and academic term
- `class_enrollment_meeting_slots`: the student's actual attendance pattern for that shared section
- `course_names.term_policy`: the authoritative full-year, semester, flexible-attendance, lunch, variable-credit, or versioned format

Full-year enrollments appear in both semester views. Semester enrollments appear only in their selected semester. Full-year Lunch is the intentional exception at the roster layer: one user choice expands into separate Semester 1 and Semester 2 enrollments.

Removing a student's enrollment does not delete the shared class. Editing or deleting a shared class is an administrative operation because it can affect every enrolled student.

The Worker resolves the caller from a session or a server-side service key. Domain functions check permissions, suspension and schedule visibility in the same SQLite transaction as the operation. The browser receives the public API origin. Keep service and maintenance keys, OAuth secrets, Gemini and Resend credentials server-side.

Add a numbered Worker migration for schema changes. The Supabase SQL migrations are the reference used to compare the old and new implementations in tests.

## Deployment

The frontend and Worker have separate workflows. GitHub Pages builds on `main` after the frontend, API and prediction-worker checks pass. Set the Pages variable `VITE_API_URL` to the production API origin at cutover. The Worker workflow uses the production environment's `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_API_TOKEN` secrets. It supports deploying with maintenance enabled for the import and reopening after verification.

Use the cutover runbook to prepare production, freeze writes, transfer accounts and schedules, verify the import, switch the API domain, and roll back if needed. [API configuration](cloudflare/api-worker/README.md) · [Cutover runbook](docs/cloudflare-cutover.md)

## Brand changes

- Edit `src/config/brand.ts` for names, links, attribution, production URL, or the configured logo path.
- Replace `public/na-club-logo.png` to update the main logo and icons.
- Edit the design tokens in `src/styles/tokens.css` for colors, type, spacing, and layout values in both light and dark themes. See `docs/design/system.md` for how they are used.
- The in-app logo is drawn as SVG in `src/components/ui/BrandMark.tsx`; update it alongside the PNG.

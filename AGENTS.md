# NA ScheduleShare

A live site for students at one high school: a React app on GitHub Pages, a Cloudflare Worker API
with a SQLite Durable Object, and a Schedule Engine that runs on the operator's laptop. `README.md`
covers the features and data model, and `cloudflare/api-worker/README.md` the API, sign-in and limits.

Keep this file short: no file lists or change notes.

## Privacy and security

- The users are students. Never put names, emails, grades, schedules, share tokens, screenshots or AI
  output in logs, error reports, fixtures or commits.
- React guards are only UI. Every API function checks its caller itself; there is no row-level
  security underneath. Never trust a user ID, role or access decision from the browser.
- Don't weaken schedule visibility, rosters, access requests, suspension, share links or audit
  logging. After touching any of them, run `pnpm test:privacy`.
- An unavailable share link always gives the same generic response, whatever the reason.
- Secrets never go in frontend code or `VITE_*` variables.
- Screenshot-import output is untrusted. It must match the approved catalogue and pass normal
  validation. Uploads are kept in memory only.

## Production

- Merging to `main` publishes the site once checks pass. The API deploys separately, so deploy an API
  change the site needs first.
- Deploy the API with the **Test and deploy ScheduleShare API** workflow and `maintenance` set to
  `off`. It defaults to `on`, which takes the live site's API down. `pnpm worker:deploy` does too.
- `pnpm migrate import` replaces all production data. Never run it without the user's explicit
  go-ahead.
- Schema changes are new numbered files in `cloudflare/api-worker/src/db/migrations/`. Never edit a
  deployed one.
- R2 must stay in the free tier. Reach the bucket only through `storage(env)`, and don't add public
  access, custom domains, lifecycle rules or buckets.
- `supabase/migrations/` is the reference for the API parity tests. Nothing deploys from it, but
  don't delete it.

## Schedule rules

- `course_names.term_policy` decides a course's format, not its name.
- Classes are shared. A student's own pattern goes in `class_enrollment_meeting_slots`, not in a
  duplicate class, and removing an enrollment never deletes the class.
- Conflicts are checked per semester and per A/B day.
- Lunch and Study Hall have special rules (README, "Important Lunch and Study Hall behavior"). Their
  teacher is always `N/A`, and full-year Lunch is stored as two semester enrollments.
- Normalize teacher names only through `src/lib/teacher.ts`.
- The Schedule Engine never invents sections and returns at most three schedules. Its rules exist in
  both `src/lib/scheduleEngineRules.ts` and `schedule-engine-worker/src/schedule-policy.ts`. Change
  both.

## Working here

- Read `docs/design/system.md` before UI work and `docs/observability.md` before adding error
  reporting. Report failures a developer should fix; show expected errors in the UI.
- `pnpm dev` runs with demo data. Add `?demo=guest` before the `#` for the signed-out view.
- Leave `backup/` alone.

Use pnpm. Run the checks for what you changed:

- Site: `pnpm typecheck`, `pnpm lint`, `pnpm test`, `pnpm build`
- API: `pnpm api:typecheck`, `pnpm test:api`
- Schedule Engine: `pnpm typecheck`, `pnpm test:schedule-engine`
- After changing a dependency, also run `pnpm test:api`. The API shares the root `package.json` and
  needs some packages the site doesn't use, such as `@fontsource/inter`.
- After changing `wrangler.toml` bindings: `pnpm api:types`

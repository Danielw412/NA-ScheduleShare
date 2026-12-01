# Move ScheduleShare from Supabase to Cloudflare

The cutover moves accounts, schedules, access grants, share tokens, settings, job history and profile pictures. GitHub Pages serves the site. The laptop Schedule Engine continues to process predictions. Use the same Git revision for the Worker, the migration CLI, the site and the laptop adapter.

## Prepare production

1. Record the current Pages release, the Worker and version serving `schedule-api.naclubs.net`, and the settings needed to return both to service. Take a restorable Supabase database backup and retain a separate copy of Storage objects. Keep exports in a private directory outside the checkout. The bundle includes student data and password verifiers.
2. Create the R2 bucket `na-scheduleshare-avatars` in the account that owns `schedule-api.naclubs.net`. Set the production Worker secrets, configure the Resend sender, disable email click tracking for reset links and register `https://schedule-api.naclubs.net/auth/google/callback` with Google. [Worker configuration](../cloudflare/api-worker/README.md)

## Freeze the source and take the final export

Pause merges to `main` from the production maintenance deployment through the first successful application request on the new backend. Both release workflows deploy the current commit of `main`. Schedule downtime for the database and Storage snapshot. The database export uses a single read-only transaction. Profile pictures are exported separately. An old browser tab can still write directly to Supabase after the website changes.

1. Put the website into maintenance, stop the laptop queue after its active job finishes, and suspend the Supabase bell-sync and issue-retention cron jobs. Let outstanding imports, sign-ins, password resets and scheduled writes drain.
2. Block the old application's write paths at the source, including authenticated and anonymous RPCs, Auth, Edge Functions and Storage uploads or deletes. Keep the operator's read-only database connection and authenticated Storage reads available. Verify with an already-open client that edits and uploads are refused. Keep the freeze in place through verification and the switch.
3. Set `SUPABASE_DB_URL` to the source Postgres connection string with TLS, `SUPABASE_URL` to that project's HTTPS origin and `SUPABASE_SERVICE_ROLE_KEY` to its server-side Storage credential. Use Node 24 or a compatible project-supported version. Replace `<bundle>` below with a new, private directory.

   ```sh
   pnpm migrate export --out <bundle>
   pnpm migrate export-avatars --bundle <bundle>
   pnpm migrate import --bundle <bundle> --dry-run
   ```

4. Inspect `report.json`, `manifest.json` and `avatars/manifest.json`. The avatar export checks the bucket and objects against the database snapshot and binds its inventory to that bundle, including when the bucket is empty. Reconcile the reported account resets, unsupported identities, row counts, missing pictures and orphaned folders against the source. Resolve unexpected omissions and repeat from a fresh directory. The optional flags for excluding unsupported accounts or skipping invalid pictures discard data and require an explicit decision about those records.

### Accounts

Account IDs and linked Google subjects carry over. Everyone signs in again. Existing reset links and sessions expire at the switch. The browser derives the password key with bcrypt. Supported cost-10 credentials carry over as a salt and verifier. Other password formats or costs require a reset. Legacy administrators whose mailbox ownership was unproven also need an authoritative Google sign-in or a reset link sent to their mailbox before using elevated access. The export report identifies affected accounts by ID.

## Import and switch production

1. Prepare the production R2 binding, Worker secrets and GitHub production environment. Keep the Pages variable `VITE_API_URL` unset during initial preparation to hold the public site deployment. Deploy the migration revision with maintenance **on** using the **Test and deploy ScheduleShare API** workflow on `main`. During the maintenance window, transfer the custom domain from the previous share Worker to the deployed `na-scheduleshare-api` Worker. Confirm the binding in Cloudflare. [Domain configuration](custom-domain-cutover.md)
2. Set `MIGRATION_API_URL=https://schedule-api.naclubs.net` and load that Worker's `MAINTENANCE_KEY` on the operator's machine. Check that `GET /health` returns 200 and an ordinary application request returns 503. The import command **replaces all application rows and reconciles the target's profile pictures**. Confirm the hostname and backup before running it.

   ```sh
   pnpm migrate import --bundle <bundle> --confirm replace-all-data
   pnpm migrate verify --bundle <bundle>
   ```

3. Require successful exits and matching rows, SHA-256 checksums and picture inventory. Check that `GET /health/cutover` returns `ready: true` and that `importRelease` and `release` both match the migration commit. Keep maintenance on after a mismatch. The loader retries lost responses. If a run dies, stop the old process, retain the source freeze, inspect the failed operation and repeat the import from the same verified bundle with `--takeover`. Takeover restarts the import and replaces the target rows again.
4. Set the GitHub Pages variable `VITE_API_URL=https://schedule-api.naclubs.net` and dispatch **Test and deploy GitHub Pages** on the same revision of `main`. Configure the laptop's `SCHEDULESHARE_API_URL` and `SCHEDULESHARE_SERVICE_KEY` for production. Once the new site is published, dispatch a new **Test and deploy ScheduleShare API** run with maintenance **off**. Make an application request and confirm `/health/cutover` reports `opened: true` before resuming merges and the laptop worker. [Schedule Engine configuration](../schedule-engine-worker/README.md)
5. Check an existing share, sign-in with a migrated account, a private schedule's access restrictions, and a profile picture. Use a test account for Google sign-in, a Resend reset link, screenshot import and a prediction job. Check the first scheduled bell sync and Cloudflare request and CPU usage. Keep the old backend write-frozen while the rollback decision is open.

## Rollback and retirement

**Before Cloudflare accepts writes**, keep the new Worker in maintenance, restore the old share-domain binding and Pages release, point the laptop back to the old backend and restore the previous Supabase access and cron settings. The frozen source contains the state at cutover.

**After Cloudflare accepts writes**, stop the laptop, enable Worker maintenance and preserve the Cloudflare database and R2 state before choosing a recovery point. Compare changes since the export. Returning to the frozen Supabase snapshot would omit those changes. Reconcile them or obtain agreement on the recovery point before reopening the old deployment. Reverting Worker code alone does not revert Durable Object or R2 data.

After acceptance and the agreed retention period, retire old Supabase writers, jobs, provider callbacks and credentials. Retain or dispose of student-data backups according to the school's retention policy.

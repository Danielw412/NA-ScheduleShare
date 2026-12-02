# Bell-schedule Google Docs sync setup

The `bell-schedule-sync` Worker route reads the anonymous plain-text export of the link-visible NASH newsletter, asks the currently active ScheduleShare Gemini model for structured calendar facts, validates every date and evidence quote, and applies only AI-managed school-day rows. Bell times come from the database definitions managed in Administration, so the detector never reads the bell-schedule Google Doc. Manual assignments stay locked until an administrator explicitly unlocks or clears them.

The Worker needs its server-side `GEMINI_API_KEY` to interpret the public newsletter.

## 1. Make the source Docs publicly exportable

1. Open the newsletter's **Share** dialog.
2. Set **General access** to **Anyone with the link** and the role to **Viewer**.
3. Confirm the document can be opened in a private/incognito browser window without signing in.

The function extracts the document ID from the configured URL and fetches Google's public `https://docs.google.com/document/d/DOCUMENT_ID/export?format=txt` endpoint. It sends no Google API key, OAuth token, cookie, or authorization header. Keep sensitive information out of these public documents.

The seeded source is:

- NASH newsletter: `https://docs.google.com/document/d/1eUkh1tDSTTzIVooFoo5JZs0pzUp6GAqdk0DIse96IJU/edit`

The URL remains editable in Administration → Bell schedules.

## 2. Configure and verify the Worker

Set `GEMINI_API_KEY` for the Worker environment being tested. The five-minute Cloudflare Cron Trigger calls the due check in-process. Signed-in administrators can preview or run a sync from the site. [API configuration](../cloudflare/api-worker/README.md)

Open Administration → **Bell schedules**.

1. Confirm the newsletter source URL.
2. Click **Preview now**. A successful preview proves the public text export is readable, Gemini is configured, and the structured extraction passes validation. It does not change calendar dates.
3. Expand the newest run and inspect the source section, evidence, raw Gemini JSON, validated extraction, applied dates, and skipped manual overrides.
4. Click **Sync now** once the output is correct.
5. Set the daily Eastern time (default `6:00 AM`), enable daily detection, and save.

The database claims a scheduled date atomically, so repeated five-minute checks cannot start the same daily run twice. A successful source-section hash is also idempotent: an unchanged newsletter is recorded as skipped rather than reapplied.

## Operational safety

- The detector reads only the newest two `Weekly Schedule` sections and accepts dates only from 14 days ago through 35 days ahead within the configured school year.
- Source fetches are restricted to Google Docs public plain-text export URLs and are rejected if they return an HTML sign-in page or exceed the bounded document size.
- Every evidence quote must occur in the selected source text.
- The exact phrase `activity period` maps to Activity Bell Schedule #1. `Activities Fair` or `Student Activities Fair` alone is forced back to Regular.
- Gemini uses temperature `0`, structured JSON, `HIGH` thinking, and `includeThoughts=false`; reasoning thoughts are neither returned nor stored.
- Manual calendar rows are locked and reported as skipped. **Unlock for AI** converts selected rows to AI-managed status; **Clear overrides** restores the normal Regular weekday fallback.
- The newest 100 sync runs are retained. New-school-year reset clears date assignments and sync history while preserving definitions, edited bell times, source URLs, and automation configuration.

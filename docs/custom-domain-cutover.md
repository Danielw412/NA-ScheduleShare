# ScheduleShare custom-domain cutover

Production site: `https://schedule.naclubs.net/`

Worker/API: `https://schedule-api.naclubs.net/`

## 1. Put `naclubs.net` on Cloudflare DNS

1. Add `naclubs.net` to the correct Cloudflare account.
2. At the registrar, replace the current nameservers with the two nameservers Cloudflare assigns.
3. Wait until Cloudflare marks the zone **Active**.

Do not create a wildcard `*.naclubs.net` record.

## 2. Point the ScheduleShare subdomain to GitHub Pages

In Cloudflare DNS, create:

| Type | Name | Target | Proxy status | TTL |
| --- | --- | --- | --- | --- |
| CNAME | `schedule` | `danielw412.github.io` | DNS only | Auto |

The target must not include `/NA-ScheduleShare`.

In GitHub, open **NA-ScheduleShare → Settings → Pages**:

1. Set **Custom domain** to `schedule.naclubs.net`.
2. Save it and wait for the DNS check to pass.
3. Enable **Enforce HTTPS** when GitHub makes the option available.

## 3. Configure the application and API domains

The Worker config sets `SITE_URL`, `API_ORIGIN`, and the allowed frontend origins and redirects. Register `https://schedule-api.naclubs.net/auth/google/callback` in the Google OAuth client. During the backend migration the API hostname already belongs to the old share Worker. Coordinate its transfer and the Pages deployment with the verified database import. [Cutover runbook](cloudflare-cutover.md)

Set the GitHub Pages variable `VITE_API_URL=https://schedule-api.naclubs.net` when the production API is ready. The Pages build uses that origin for both API calls and public share links.

## 4. Verify

Check all of the following:

- `https://schedule.naclubs.net/` loads with no missing CSS or images.
- Google sign-in returns to `https://schedule.naclubs.net/`.
- Email/password sign-in works.
- Students can add a class manually while screenshot uploads are paused. The Schedule page offers manual entry, and the API returns HTTP 503 for a new screenshot import.
- A generated share link starts with `https://schedule-api.naclubs.net/share/` and redirects into ScheduleShare.
- GitHub Pages shows HTTPS enforcement enabled.

After the transition is stable, the old GitHub Pages redirect URL and legacy Worker origin can be removed.

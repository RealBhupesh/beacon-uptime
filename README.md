# Beacon Uptime

A private uptime monitor for you and your team, built for Cloudflare. Beacon monitors up to 10 sites, discovers safe same-origin endpoints, runs authenticated API checks as often as every minute, executes one sandbox browser journey per hour, and keeps 30 days of results and 13 months of daily statistics in D1.

## Features

- Safe endpoint discovery from HTML, sitemaps, robots.txt, and OpenAPI documents
- GET/HEAD checks plus sandbox-confirmed mutating API requests with encrypted credentials
- TCP port checks for mail, databases, SSH and other services, with optional TLS and expected greeting
- Guided sandbox browser journeys through Cloudflare Browser Rendering
- HTTP assertions, latency, grouped incidents, and TLS expiry checks
- Incident and recovery alerts by email, Slack, Discord, Microsoft Teams, Telegram, PagerDuty, ntfy or webhook within the same minute, retried separately per destination
- Heartbeats for cron jobs and backups: Beacon alerts when a job stops checking in
- API tests and journeys can be edited without entering their saved credentials again
- Failures are confirmed by a second request before an incident opens
- Public status page with the sites you choose, their 30-day uptime, incidents and planned maintenance
- Maintenance windows, once or repeating, that silence outage alerts and stay out of uptime
- Alert rules per destination, quiet hours, reminders for open outages and a weekly summary
- Incident timeline with acknowledgement, cause, and private or public notes
- Evidence for failures: the start of the response, and a screenshot of a failed journey
- Warnings for expiring domains, changed DNS records and sites much slower than their own normal
- Optional confirmation of an outage from up to three other regions
- Separate logins with admin and view-only roles, API keys and an activity log
- Two-factor sign-in with an authenticator app and recovery codes, for the owner and every team member
- Export and import of the whole setup, with credentials encrypted by a passphrase
- Labels, search, filters and sorting on the dashboard, with bulk pause and resume
- A check interval per site, from every minute to every hour
- Password-protected operations dashboard with signed HTTP-only sessions
- Uptime reports for any period in the last 13 months, against a target per site, as CSV or PDF
- 30-day uptime, latency history, incident ledger, pause/resume, and manual tests
- One-minute Cloudflare Cron Trigger with overlap protection and concurrency capped at five

## Local setup

1. Install dependencies:

   ```bash
   npm install
   ```

2. Create the local D1 database schema:

   ```bash
   npm run db:migrate:local
   ```

3. Generate an admin password hash:

   ```bash
   npm run password:hash
   ```

4. Copy `.dev.vars.example` to `.dev.vars` and fill in the generated hash, random `SESSION_SECRET` and `ENCRYPTION_KEY` values, and optional Resend settings.

5. Run the Worker and Vite client:

   ```bash
   npm run dev
   ```

   Open `http://localhost:5173`.

## Cloudflare deployment

1. Authenticate Wrangler and create D1:

   ```bash
   npx wrangler login
   npx wrangler d1 create uptime-monitor
   ```

2. Create the Queue and replace the placeholder D1 `database_id` in `wrangler.jsonc`:

   ```bash
   npx wrangler queues create uptime-monitor
   ```

3. Build once and deploy (this also applies database migrations):

   ```bash
   npm run deploy
   ```

4. Configure secrets. Until `ADMIN_PASSWORD_HASH` and `SESSION_SECRET` are valid, every API route except the health check answers 503:

   ```bash
   npx wrangler secret put ADMIN_PASSWORD_HASH
   npx wrangler secret put SESSION_SECRET
   npx wrangler secret put RESEND_API_KEY
   npx wrangler secret put ALERT_EMAIL
   npx wrangler secret put ALERT_FROM
   npx wrangler secret put ENCRYPTION_KEY
   ```

   For Resend's test sender, `ALERT_EMAIL` must be the email associated with your Resend account and `ALERT_FROM` can be `Beacon <onboarding@resend.dev>`.

   Generate `SESSION_SECRET` and `ENCRYPTION_KEY` with `openssl rand -hex 32`. `ALERT_EMAIL` accepts several comma-separated addresses.

5. Sign in and use the bell button to send a test alert to email and every active channel. The dashboard shows a notice while no alert destination is set up or the scheduler is not running.

6. Point an external monitor at `https://<your-worker>/api/health`. It needs no login, answers 200 while scheduled runs complete, and 503 once they have stopped for five minutes. Beacon cannot email you about its own outage.

The one-minute Cron Trigger, Queue consumer, and Browser Rendering binding are declared in `wrangler.jsonc` and installed with the deployment. Hourly work rotates through enabled journeys to keep browser usage bounded.

### Alert channels

Add up to five destinations on the **Alerts** page: Slack, Discord, Microsoft Teams, Telegram, PagerDuty, ntfy or your own webhook. They need `ENCRYPTION_KEY`, because their addresses, tokens and keys let anyone who has them post. Email is optional once a channel exists.

- **Microsoft Teams** needs a webhook from the Workflows app; the older Office connector addresses are retired and refused. Teams accepts a message before the workflow runs, so if a test reports success but nothing appears, look at the workflow's run history.
- **Telegram** needs a bot token from @BotFather and a chat ID. The bot can only write to people who messaged it first and to groups it was added to.
- **ntfy** works with ntfy.sh and with your own server over HTTPS at a public address. Topics without access control are readable by anyone who knows the name. ntfy.sh limits requests by address, and Workers share theirs with others, so use an access token if it answers 429.
- **PagerDuty** needs an Events API v2 integration key. An outage or missed job opens a critical incident, reminders are added to it, and the recovery closes it. A slowdown opens a warning that closes by itself. Certificate, domain and DNS warnings also open a warning incident, but stay open until you resolve them. Weekly summaries are not sent. A test opens an incident and closes it at once, which can still notify whoever is on call. If you pause or delete a site, job or channel, change its rules or replace the key during an outage, no recovery is sent, so resolve the incident in PagerDuty.

Webhooks receive a JSON `POST` with `id`, `kind` (`down`, `recovery`, `reminder`, `slow`, `certificate`, `domain`, `dns`, `summary` or `test`), `name`, `url`, `message` and `occurredAt`. Answer with any 2xx status; 429, 5xx and timeouts are retried. A retry can repeat an alert, so use `id` to ignore duplicates. With a signing secret, compare `x-beacon-signature` with `sha256=` plus the hex HMAC-SHA256 of `<x-beacon-timestamp>.<raw body>`, and reject old timestamps.

### Port checks

Open a site's **Ports** tab to watch a `host:port` that does not speak HTTP. Beacon opens a connection, sends nothing and closes it again. It can use TLS from the start, and can require the server's greeting to contain some text, such as `220` for mail or `SSH-` for SSH. Port checks count toward the site's status, incidents, uptime, alerts and maintenance like every other check, and toward the limit of enabled checks.

- Cloudflare blocks port 25 and connections to its own addresses. Use 465 or 587 for mail, and a host name that is not behind Cloudflare's proxy.
- With TLS the certificate must be valid for the host. STARTTLS is not negotiated: check such ports without TLS.
- Workers report a closed port, an unknown host and a refused certificate with the same error, so the message cannot tell them apart.
- Connecting and reading the greeting share a 10 second limit, and at most 8 KB is read. A server that has greeted and then stays quiet for two seconds is judged on what it sent.
- Some servers log connections that never sign in. MySQL can block a host after repeated ones: raise `max_connect_errors` or check another port.

### Heartbeats

Create a heartbeat on the **Heartbeats** page and request its address after each successful run:

```bash
0 3 * * * /opt/backup.sh && curl -fsS -m 10 --retry 5 https://<your-worker>/api/ping/<token>
```

Beacon alerts once the interval plus the allowed delay has passed, and again when the job is back. Add `/fail` to the address to report a failure immediately. Nothing is expected before the first ping, and resuming a paused heartbeat restarts its schedule. Heartbeats are separate from sites and do not affect uptime.

### Organising sites

Give a site up to five labels of 24 characters when you add it or in its settings. The dashboard searches names and addresses, filters by label and status, and sorts by problems, name or response time. The choice is part of the address, so it can be bookmarked. **Pause** and **Resume** next to the filters apply to every site shown, after a confirmation. All of them change together or none does:

```bash
curl -fsS -X PATCH https://<your-worker>/api/sites/enabled \
  -H "Authorization: Bearer bcn_..." -H "Content-Type: application/json" \
  -d '{"ids":[1,2],"enabled":false}'
```

A site is checked every 1, 5, 15, 30 or 60 minutes, which applies to all of its checks and API tests. Journeys stay hourly. Checks are spread over the interval. An outage can start up to one interval before Beacon notices it, and incidents begin when it was noticed. From then on every check of the site runs each minute until it recovers. New, edited and resumed checks also run within a minute.

### Status page

Choose the sites and publish the page under **Status page**; it is then public at `https://<your-worker>/status`. It shows names, status, uptime, incident times, announced maintenance and notes marked as public. It never contains addresses, checks, error messages, causes or people. Until it is published, the address answers 404.

- **Announcements:** write a message for problems the checks cannot see, with a severity and an optional end. It appears at the top of the page at once and stays until it ends, for at most 50 stored announcements. Only the severity *outage* changes the page's headline and the overall badge. Announcements never change a site's status or uptime, send no alerts and are not part of an export.
- **Feed:** `https://<your-worker>/api/status/feed.xml` is an Atom feed with the incidents, public notes and announcements of the last 14 days. The page links it with JavaScript, so give readers that cannot find it by themselves the full address.
- **Badges:** copy the HTML or Markdown for a small SVG under **Status page**. `/api/status/badge/overall.svg` covers the whole page and every published site has its own address; add `?show=uptime` for the uptime of the last 30 days. The overall uptime is the average of the sites. An address holds a random key instead of the site's id, survives renaming and unpublishing, and is new after an import into another account. Sites that show your badge, such as GitHub, may cache it for longer than Beacon's one minute.

### Reports

**Reports** shows uptime, average response time, incidents, downtime and the remaining error budget per site for this month, last month, the last 30 or 90 days, or any range in the last 13 months. Set the uptime target in a site's settings; it starts at 99.9%. Download the figures as CSV, or print the page and save it as PDF.

- Days are UTC days, and today counts up to now.
- Uptime is the share of measured minutes that were up, averaged over all checks of a site and rounded down to three decimals. The error budget is what the target allows to fail of those minutes.
- Minutes during planned maintenance count towards neither. Downtime is how long incidents were open, so it can differ from the used budget: one failing check of several opens an incident but uses only its share. It can also include maintenance if an outage was already open or a window was added later; that part is shown separately, based on the windows as they are set up now.
- Periods with gaps of more than an hour and 1% are marked. Pauses, maintenance, the time before a site was added and history deleted before upgrading are not measured. Deleting a site or check deletes its history.
- The same data is available at `/api/reports?from=2026-01-01&to=2026-01-31`.

### Team and API keys

The owner signs in with the password from `ADMIN_PASSWORD_HASH` and no username. Under **Settings**, add up to 20 people who can either change everything or only look. Changing a role, blocking someone or setting a new password takes effect immediately.

API keys work on the same `/api` routes the dashboard uses, except team members, keys, activity, export and import:

```bash
curl -fsS https://<your-worker>/api/sites \
  -H "Authorization: Bearer bcn_..." -H "Content-Type: application/json" \
  -d '{"name":"Shop","primaryUrl":"https://shop.example.com"}'
```

### Two-factor sign-in

Everyone, including the owner, can turn it on for themselves under **Settings**: scan the QR code with an authenticator app, type the code it shows, and save the ten recovery codes. From then on Beacon asks for a 6-digit code after the password. Turning it on signs out your other devices.

- It needs `ENCRYPTION_KEY`, because the authenticator secret is stored encrypted. The QR code is drawn in the browser; no other service sees the secret.
- A code works once, and may be up to 30 seconds early or late. After 10 wrong codes in 24 hours an account accepts only recovery codes for the rest of that time.
- A recovery code replaces the app once. Turning two-factor sign-in off or creating new recovery codes takes the password and a code of either kind.
- Admins see who has it on and can reset it for a team member who lost their phone. That also signs the person out, and their password alone is enough until they set it up again.
- API keys never ask for a code, so treat them like passwords. It is not included in exports.

**Sign out other devices** on the same page ends all other sessions of your own account without changing `SESSION_SECRET`.

**Locked out.** If the phone is gone, or `ENCRYPTION_KEY` was changed and codes can no longer be checked, sign in with a recovery code, turn two-factor sign-in off and set it up again. Restoring the old key works too. A team member without recovery codes asks an admin for a reset. Nobody can reset the owner from the dashboard or the API; that takes access to the Cloudflare account:

```bash
npx wrangler d1 execute uptime-monitor --remote --command "DELETE FROM two_factor WHERE account = 'owner'; DELETE FROM login_attempts WHERE client = 'code:owner'"
```

Afterwards the owner signs in with the password alone. Changing `ADMIN_PASSWORD_HASH` does not turn two-factor sign-in off.

### Moving to another account

Export under **Settings** with a passphrase, deploy the new Worker, then import the file there. The new Worker may use a different `ENCRYPTION_KEY`. Without a passphrase, the file holds no credentials: affected tests and journeys arrive paused, alert channels must be added again and heartbeats get new addresses. History, team members and API keys are never exported. An import only adds; it does not change what is already there.

### Upgrading an existing deployment

- **Regenerate `ADMIN_PASSWORD_HASH`** with `npm run password:hash`. Earlier hashes used 210,000 PBKDF2 iterations, which deployed Workers reject (the limit is 100,000), so they are refused.
- `npm run deploy` applies every migration from `0003` on before publishing. The first backfills daily statistics from existing results; the others add tables and columns without changing existing data. The numbers `0006` and `0007` are not used. It also creates the `RegionProbe` Durable Object, which the Free plan supports.
- Migration `0008` adds uptime targets, which start at 99.9%. Reports begin with the 30 days of statistics that exist already.
- Migration `0010` adds a table for two-factor sign-in. It is off for everyone until they turn it on, and existing sessions stay valid.
- Migration `0011` adds labels and check intervals. Existing sites keep being checked every minute.
- Domain monitoring and slowdown alerts are on for existing sites. Turn them off in a site's settings if you do not want them.
- Keep `ENCRYPTION_KEY` unchanged. Changing it makes stored credentials unreadable; affected checks are skipped with a warning until you save them again, and accounts with two-factor sign-in need a recovery code (see "Locked out").
- Changing the password or `SESSION_SECRET` signs out every session.

## Operations

- **Limits:** 10 sites, 110 enabled checks, 20 heartbeats, 5 alert channels, 50 maintenance windows, 20 team members and 20 API keys. Use the Workers Paid plan for more than a handful of checks: the Free plan's per-invocation CPU and D1 query limits are easy to exceed, and one-minute checks write about 1,440 results per check per day. A 15-minute interval writes about 96.
- **Alerts:** a failing scheduled GET, HEAD, OPTIONS or port check is repeated after two seconds; mutating checks are never repeated. Undelivered alerts are retried up to 10 times, then shown on the dashboard.
- **Maintenance:** checks keep running and are listed, but do not count. If a site is still down when the window ends, the next check opens an incident. Heartbeats are not covered; pause them instead.
- **Quiet hours:** alerts wait until quiet hours end. A site that recovered meanwhile sends only its recovery.
- **Uptime:** is measured in minutes, not checks. A success stands for the time since the previous check, at most one interval, and a failure for one minute. Rechecking a failing site every minute therefore does not exaggerate an outage. The unknown time between the last success and the first failure is left out.
- **Slowdowns:** compare the latest results of a site's main check with its own average. They need about half a day of history first, or 30 checks if that takes longer. At one-minute checks a slowdown is reported after about 10 minutes, at longer intervals after two or three slow checks.
- **Regions:** only a failing GET, HEAD, OPTIONS or port check is repeated elsewhere. If any chosen region reaches the site it counts as degraded, not down. Cloudflare treats the region as a strong hint, not a guarantee.
- **Domains:** expiry comes from the public registry (RDAP), which some endings such as `.io` do not offer. DNS records come from Cloudflare's public resolver, which therefore sees the monitored host names. A change is reported once it has been seen twice.
- **Evidence:** saved credentials and secret-looking fields are removed from responses, and typed secrets are covered in screenshots. Pages can still show other private data to signed-in users. The five latest screenshots per journey are kept.
- **TLS expiry:** read over a separate TLS 1.2 connection. Workers cannot open such connections to hosts behind Cloudflare, and TLS 1.3-only servers encrypt their certificate, so those sites show the expiry as not available. Uptime checks are unaffected.
- **Retention:** raw results older than 30 days are deleted hourly, as are the timeline, notes and affected checks of incidents closed that long ago. Daily statistics and the incident itself (times, cause) are kept for 13 months, for reports only. With 110 checks that is about 44,000 rows of daily statistics. The activity log is kept for 90 days.
- **Logs:** failures are logged with their stage; follow them with `npx wrangler tail`.
- **Backups:** D1 Time Travel can restore an earlier state with `npx wrangler d1 time-travel restore uptime-monitor`.

## Verification

```bash
npm run lint
npm run typecheck
npm test
npm run build
npx wrangler deploy --dry-run
npm run test:e2e
```

The same steps run in GitHub Actions. Integration tests apply the real migrations to a throwaway local D1 database.

## Security notes

Beacon rejects localhost and literal private-network URLs and port check hosts, strips URL credentials, follows only bounded same-origin discovery redirects, and limits response inspection to 1 MB. API and journey credentials and the addresses, tokens and keys of alert channels are encrypted with `ENCRYPTION_KEY` before entering D1. Only sandbox-confirmed mutating checks and sandbox-host browser journeys are accepted. Sessions use `SameSite=Strict`, HTTP-only cookies, signed expiry data, and same-origin mutation checks. Failed logins are limited to 10 per client address in 15 minutes, and wrong authenticator codes to 10 per account in 24 hours. Recovery codes have 80 random bits and are stored as SHA-256 hashes. Credentials are never forwarded when a check is redirected to another origin, and must be entered again when a test is moved to one. Team passwords are stored as salted PBKDF2 hashes and API keys as SHA-256 hashes. View-only accounts are refused every change by the Worker, not just by the interface, and do not see heartbeat addresses. Backup credentials are encrypted with AES-GCM under a key derived from the passphrase, so choose a long one. Heartbeat addresses are public by design: they contain a random 192-bit token and can only record a ping.

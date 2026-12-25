# Beacon Uptime

A private, one-owner uptime monitor built for Cloudflare. Beacon monitors up to 10 sites, discovers safe same-origin endpoints, runs authenticated API checks every minute, executes one sandbox browser journey per hour, and retains 30 days of history in D1.

## Features

- Safe endpoint discovery from HTML, sitemaps, robots.txt, and OpenAPI documents
- GET/HEAD checks plus sandbox-confirmed mutating API requests with encrypted credentials
- Guided sandbox browser journeys through Cloudflare Browser Rendering
- HTTP assertions, latency, grouped incidents, and TLS expiry checks
- Incident and recovery email within the same minute, with retries and deduplication
- Failures are confirmed by a second request before an incident opens
- Password-protected operations dashboard with signed HTTP-only sessions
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

5. Sign in and use the bell button to send a test alert. The dashboard shows a notice while email is off or the scheduler is not running.

6. Point an external monitor at `https://<your-worker>/api/health`. It needs no login, answers 200 while scheduled runs complete, and 503 once they have stopped for five minutes. Beacon cannot email you about its own outage.

The one-minute Cron Trigger, Queue consumer, and Browser Rendering binding are declared in `wrangler.jsonc` and installed with the deployment. Hourly work rotates through enabled journeys to keep browser usage bounded.

### Upgrading an existing deployment

- **Regenerate `ADMIN_PASSWORD_HASH`** with `npm run password:hash`. Earlier hashes used 210,000 PBKDF2 iterations, which deployed Workers reject (the limit is 100,000), so they are refused.
- `npm run deploy` applies migration `0003` before publishing. It backfills daily statistics from existing results.
- Keep `ENCRYPTION_KEY` unchanged. Changing it makes stored credentials unreadable; affected checks are skipped with a warning until you save them again.
- Changing the password or `SESSION_SECRET` signs out every session.

## Operations

- **Limits:** 10 sites and 110 enabled checks. Use the Workers Paid plan for more than a handful of checks: the Free plan's per-invocation CPU and D1 query limits are easy to exceed, and one-minute checks write about 1,440 results per check per day.
- **Alerts:** a failing scheduled GET, HEAD or OPTIONS check is repeated after two seconds; mutating checks are never repeated. Undelivered email is retried up to 10 times, then shown on the dashboard.
- **TLS expiry:** read over a separate TLS 1.2 connection. Workers cannot open such connections to hosts behind Cloudflare, and TLS 1.3-only servers encrypt their certificate, so those sites show the expiry as not available. Uptime checks are unaffected.
- **Retention:** raw results, incidents and daily statistics older than 30 days are deleted hourly.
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

Beacon rejects localhost and literal private-network URLs, strips URL credentials, follows only bounded same-origin discovery redirects, and limits response inspection to 1 MB. API and journey credentials are encrypted with `ENCRYPTION_KEY` before entering D1. Only sandbox-confirmed mutating checks and sandbox-host browser journeys are accepted. Sessions use `SameSite=Strict`, HTTP-only cookies, signed expiry data, and same-origin mutation checks. Failed logins are limited to 10 per client address in 15 minutes. Credentials are never forwarded when a check is redirected to another origin.

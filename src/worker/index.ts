import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { HTTPException } from "hono/http-exception";
import { secureHeaders } from "hono/secure-headers";
import { D1Repository, MAX_SITES } from "./db/repository";
import type { AppContext } from "./context";
import { AccessStore } from "./db/access-store";
import { MaintenanceStore } from "./db/maintenance-store";
import { accountOf, TwoFactorStore } from "./db/two-factor-store";
import { hashApiKey, passwordSchema, type Principal } from "./domain/access";
import { describeActivity } from "./domain/activity";
import { createPasswordHash, createSessionToken, readSessionToken, verifyPassword } from "./domain/auth";
import { authConfigProblems, emailConfigured, encryptionConfigured, sessionSigningKey } from "./domain/config";
import { LimitError } from "./domain/errors";
import { maintenanceEnd } from "./domain/maintenance";
import { isAllowedMutationOrigin } from "./domain/security";
import { InputError, parseInput } from "./domain/settings";
import { createAccessRoutes } from "./routes/access";
import { createAnnouncementsRoutes } from "./routes/announcements";
import { createChannelsRoutes } from "./routes/channels";
import { createChecksRoutes } from "./routes/checks";
import { createPortsRoutes } from "./routes/ports";
import { createHeartbeatsRoutes, createPingRoutes } from "./routes/heartbeats";
import { createJourneysRoutes } from "./routes/journeys";
import { createIncidentsRoutes, createMaintenanceRoutes, createSettingsRoutes } from "./routes/operations";
import { parseId } from "./routes/params";
import { allowEmbedding, createPublicStatusRoutes } from "./routes/public-status";
import { createReportsRoutes } from "./routes/reports";
import { createSitesRoutes } from "./routes/sites";
import { createTwoFactorRoutes } from "./routes/two-factor";
import { runQueueBatch, runScheduled } from "./scheduled";
import { sendTestAlert } from "./services/alert-delivery";
import { exportBackup, exportSchema, importBackup, importSchema } from "./services/backup";
import { RegionProbe } from "./services/region-probe";
import type { MonitorQueueMessage } from "./services/scheduler";
import { spendSignInCode } from "./services/second-factor";
import { forgetStatusPage } from "./services/status-page";
import type { Env } from "./types";

const SESSION_TTL_SECONDS = 60 * 60 * 24 * 7;
const LOGIN_LIMIT = { limit: 10, windowMs: 15 * 60_000 };
const HEARTBEAT_STALE_MS = 5 * 60_000;

const READ_METHODS = ["GET", "HEAD", "OPTIONS"];
/** Credentials and the record of who did what are for signed-in admins, not for scripts. */
const PEOPLE_ONLY = /^\/api\/(?:access|export|import)(?:\/|$)/;
const app = new Hono<AppContext>();

app.onError((error, context) => {
  if (error instanceof HTTPException) return context.json({ error: error.message }, error.status);
  if (error instanceof InputError) return context.json({ error: error.message }, 400);
  if (error instanceof LimitError) return context.json({ error: error.message }, 409);
  if (error instanceof SyntaxError) return context.json({ error: "Request body must be valid JSON" }, 400);
  console.error("Request failed", {
    method: context.req.method,
    path: context.req.path,
    error: error.stack ?? String(error),
  });
  return context.json({ error: "Something went wrong. Check the Worker logs for details." }, 500);
});

// Registered before the size and origin rules: a job posting its whole log must still count as alive.
app.use("/api/ping/*", async (context, next) => {
  context.set("repository", new D1Repository(context.env.DB));
  return next();
});
app.route("/api/ping", createPingRoutes());

// Outside secureHeaders, which would otherwise have the last word on who may embed a badge.
app.use("/api/status/badge/*", allowEmbedding);
app.use("/api/*", secureHeaders({ xFrameOptions: "DENY", referrerPolicy: "no-referrer" }));
const limitBody = (kilobytes: number) =>
  bodyLimit({
    maxSize: kilobytes * 1024,
    onError: (context) => context.json({ error: "Request body is too large" }, 413),
  });
const usualLimit = limitBody(256);
const backupLimit = limitBody(2048);
app.use("/api/*", (context, next) => (context.req.path === "/api/import" ? backupLimit : usualLimit)(context, next));
app.use("/api/*", async (context, next) => {
  context.header("cache-control", "no-store");
  if (!READ_METHODS.includes(context.req.method) && !isAllowedMutationOrigin(context.req.raw)) {
    return context.json({ error: "Invalid request origin" }, 403);
  }
  context.set("repository", new D1Repository(context.env.DB));
  return next();
});

/** Unauthenticated so an external service can watch the watcher. Reveals no site details. */
app.get("/api/health", async (context) => {
  try {
    const lastRunAt = await context.var.repository.getHeartbeat();
    const running = lastRunAt !== null && Date.now() - new Date(lastRunAt).getTime() < HEARTBEAT_STALE_MS;
    return context.json({ status: running ? "ok" : "stalled", lastRunAt }, running ? 200 : 503);
  } catch (error) {
    console.error("Health check failed", { error: String(error) });
    return context.json({ status: "unavailable", lastRunAt: null }, 503);
  }
});

/** Unauthenticated on purpose, and answers only once the owner has published the page. */
app.route("/api/status", createPublicStatusRoutes());

app.use("/api/*", async (context, next) => {
  const problems = authConfigProblems(context.env);
  if (problems.length === 0) return next();
  console.error("Beacon is not configured", { problems });
  return context.json({ error: `Beacon is not configured: ${problems.join("; ")}` }, 503);
});

async function startSession(context: Context<AppContext>, user: { uid?: number; ver?: number } = {}) {
  setCookie(
    context,
    "beacon_session",
    await createSessionToken(sessionSigningKey(context.env), new Date(), SESSION_TTL_SECONDS, user),
    {
      httpOnly: true,
      secure: new URL(context.req.url).protocol === "https:",
      sameSite: "Strict",
      path: "/",
      maxAge: SESSION_TTL_SECONDS,
    },
  );
}

/** Counts an attempt, and answers the request once there were too many from this address. */
async function tooManyAttempts(context: Context<AppContext>, client: string): Promise<Response | null> {
  const retryAfter = await context.var.repository.consumeLoginAttempt(client, LOGIN_LIMIT);
  if (retryAfter === 0) return null;
  context.header("retry-after", String(retryAfter));
  return context.json({ error: `Too many attempts. Try again in ${Math.ceil(retryAfter / 60)} minute(s).` }, 429);
}

app.post("/api/auth/login", async (context) => {
  const body = await context.req.json<{ username?: unknown; password?: unknown; code?: unknown } | null>();
  const password = body?.password;
  const username = typeof body?.username === "string" ? body.username.trim().toLowerCase().slice(0, 100) : "";
  const isOwner = username === "" || username === "owner";
  const rejected = { error: isOwner ? "Invalid password" : "Invalid username or password" };
  if (typeof password !== "string" || password.length === 0 || password.length > 1024) {
    return context.json(rejected, 401);
  }
  const client = context.req.header("cf-connecting-ip") ?? "local";
  const blocked = await tooManyAttempts(context, client);
  if (blocked) return blocked;

  const access = new AccessStore(context.env.DB);
  const user = isOwner ? undefined : await access.findUser(username);
  // Unknown names are checked against a real hash too, so response times do not reveal who exists.
  const valid = await verifyPassword(password, user?.passwordHash ?? context.env.ADMIN_PASSWORD_HASH);
  if (!valid || (!isOwner && !user?.enabled)) return context.json(rejected, 401);

  const secondFactor = new TwoFactorStore(context.env.DB);
  const account = accountOf(user?.id);
  // Read before the second factor: if that is being turned on right now, this session must be among the ended ones.
  const session = user ? { uid: user.id, ver: user.sessionVersion } : { ver: await secondFactor.ownerSessionVersion() };
  let signedIn = "Signed in";
  if ((await secondFactor.get(account))?.enabledAt) {
    // No session and no reset of any limit yet: the password alone proves only half.
    if (body?.code === undefined) return context.json({ authenticated: false, codeRequired: true });
    const spent = await spendSignInCode(context.env, context.var.repository, account, body.code);
    if ("failure" in spent) {
      const { error, status, retryAfter } = spent.failure;
      if (retryAfter) context.header("retry-after", String(retryAfter));
      return context.json({ error, codeRequired: true }, status === 400 ? 401 : status);
    }
    if (spent.accepted === "recovery") signedIn = "Signed in with a recovery code";
  }

  await context.var.repository.clearLoginAttempts(client);
  await startSession(context, session);
  if (user) await access.recordLogin(user.id);
  await record(context, user?.name ?? "Owner", signedIn);
  return context.json({ authenticated: true });
});

async function identify(context: Context<AppContext>): Promise<Principal | null> {
  const access = new AccessStore(context.env.DB);
  const bearer = context.req.header("authorization")?.match(/^Bearer (bcn_[0-9a-f]{48})$/)?.[1];
  if (bearer) {
    const key = await access.useKey(await hashApiKey(bearer));
    return key && { kind: "key", id: key.id, name: `API key ${key.name}`, role: key.role };
  }
  const token = getCookie(context, "beacon_session");
  const claims = token ? await readSessionToken(token, sessionSigningKey(context.env)) : null;
  if (!claims) return null;
  if (claims.uid === undefined) {
    const current = await new TwoFactorStore(context.env.DB).ownerSessionVersion();
    return (claims.ver ?? 1) === current ? { kind: "owner", id: null, name: "Owner", role: "admin" } : null;
  }
  // Looked up every time, so removing someone or changing their role takes effect at once.
  const user = await access.getUser(claims.uid);
  if (!user?.enabled || user.sessionVersion !== claims.ver) return null;
  return { kind: "user", id: user.id, name: user.name, role: user.role };
}

async function record(context: Context<AppContext>, actor: string, action: string, target: string | null = null) {
  try {
    await new AccessStore(context.env.DB).record(actor, action, target);
  } catch (error) {
    console.error("Activity could not be recorded", { action, error: String(error) });
  }
}

app.use("/api/*", async (context, next) => {
  const principal = await identify(context);
  if (!principal) return context.json({ error: "Unauthorized" }, 401);
  const { method, path } = context.req;
  if (PEOPLE_ONLY.test(path)) {
    if (principal.kind === "key") return context.json({ error: "API keys cannot do this. Sign in instead" }, 403);
    if (principal.role !== "admin") return context.json({ error: "Only admins can do this" }, 403);
  }
  if (!READ_METHODS.includes(method) && principal.role !== "admin" && !path.startsWith("/api/auth/")) {
    return context.json({ error: "Your account can look but not change anything" }, 403);
  }
  context.set("principal", principal);
  return next();
});

app.use("/api/*", async (context, next) => {
  const { method, path } = context.req;
  if (READ_METHODS.includes(method)) return next();
  // Read up front: a deleted item has no name left afterwards. Hono keeps the parsed body for the route.
  const body = path.endsWith("/enabled") ? await context.req.json<{ enabled?: unknown; ids?: unknown }>().catch(() => undefined) : undefined;
  const activity = describeActivity(method, path, body);
  let target: string | null = null;
  if (activity?.lookup) {
    // The table comes from a fixed list, never from the request.
    target = await context.env.DB.prepare(`SELECT name FROM ${activity.lookup.table} WHERE id = ?1`).bind(activity.lookup.id).first<string>("name");
  } else if (activity?.incidentId) {
    target = await context.env.DB
      .prepare("SELECT s.name FROM site_incidents i JOIN sites s ON s.id = i.site_id WHERE i.id = ?1")
      .bind(activity.incidentId)
      .first<string>("name");
  } else if (activity?.bulk) {
    // Only the sites this really changes.
    target = await context.env.DB
      .prepare("SELECT group_concat(name, ', ') AS names FROM sites WHERE enabled <> ?2 AND id IN (SELECT value FROM json_each(?1))")
      .bind(JSON.stringify(activity.bulk.ids), activity.bulk.enabled ? 1 : 0)
      .first<string>("names");
  }
  await next();
  if (!context.res.ok) return;
  forgetStatusPage();
  if (!activity || (activity.bulk && target === null)) return;
  if (target === null && context.res.status === 201) {
    const created = await context.res.clone().json<Record<string, { name?: string } | string>>().catch(() => null);
    const item = [created, created?.site, created?.check, created?.journey].find((entry) => entry && typeof entry === "object" && "name" in entry);
    target = item && typeof item === "object" ? String(item.name) : null;
  }
  await record(context, context.var.principal.name, activity.action, target);
});

app.get("/api/auth/session", (context) => {
  const { kind, name, role } = context.var.principal;
  return context.json({ authenticated: true, user: { kind, name, role } });
});
app.post("/api/auth/logout", (context) => {
  deleteCookie(context, "beacon_session", { path: "/" });
  return context.json({ authenticated: false });
});
app.post("/api/auth/password", async (context) => {
  const { principal } = context.var;
  if (principal.kind !== "user") {
    return context.json({ error: "The owner password is the ADMIN_PASSWORD_HASH secret on the Worker" }, 400);
  }
  const blocked = await tooManyAttempts(context, `password:${principal.id}`);
  if (blocked) return blocked;
  const body = await context.req.json<{ current?: unknown; password?: unknown } | null>();
  const password = parseInput(passwordSchema, body?.password);
  const access = new AccessStore(context.env.DB);
  const user = await access.getUser(principal.id!);
  if (!user || typeof body?.current !== "string" || !(await verifyPassword(body.current, user.passwordHash))) {
    return context.json({ error: "The current password is wrong" }, 400);
  }
  const updated = await access.updateUser(user.id, { passwordHash: await createPasswordHash(password) });
  await context.var.repository.clearLoginAttempts(`password:${principal.id}`);
  // Every other device is signed out; this one continues.
  await startSession(context, { uid: updated.id, ver: updated.sessionVersion });
  return context.json({ changed: true });
});

app.route("/api/auth", createTwoFactorRoutes({ startSession, tooManyAttempts }));
app.route("/api/sites", createSitesRoutes());
app.route("/api/sites/:siteId/checks", createChecksRoutes());
app.route("/api/sites/:siteId/ports", createPortsRoutes());
app.route("/api/sites/:siteId/journeys", createJourneysRoutes());
app.route("/api/channels", createChannelsRoutes());
app.route("/api/heartbeats", createHeartbeatsRoutes());
app.route("/api/incidents", createIncidentsRoutes());
app.route("/api/announcements", createAnnouncementsRoutes());
app.route("/api/maintenance", createMaintenanceRoutes());
app.route("/api/settings", createSettingsRoutes());
app.route("/api/reports", createReportsRoutes());
app.route("/api/access", createAccessRoutes());

app.post("/api/export", async (context) =>
  context.json(await exportBackup(context.env, parseInput(exportSchema, await context.req.json()).passphrase)),
);
app.post("/api/import", async (context) =>
  context.json(await importBackup(context.env, parseInput(importSchema, await context.req.json()))),
);

app.get("/api/evidence/:id", async (context) => {
  const image = await context.var.repository.getJourneyEvidence(parseId(context.req.param("id")));
  if (!image) return context.json({ error: "This screenshot is no longer kept" }, 404);
  return context.body(Uint8Array.from(atob(image), (character) => character.charCodeAt(0)), 200, { "content-type": "image/jpeg" });
});

app.get("/api/dashboard", async (context) => {
  const [sites, lastRunAt, warnings, channels, heartbeats, windows] = await Promise.all([
    context.var.repository.listSites() as Promise<Array<Record<string, unknown>>>,
    context.var.repository.getHeartbeat(),
    context.var.repository.listGlobalWarnings(),
    context.var.repository.listAlertChannels(),
    context.var.repository.listEnabledHeartbeats(),
    new MaintenanceStore(context.env.DB).list(),
  ]);
  const now = new Date();
  const active = sites.filter((site) => site.enabled);
  const latencies = active
    .map((site) => site.average_latency_ms)
    .filter((value): value is number => typeof value === "number");
  return context.json({
    sites: sites.map((site) => ({
      ...site,
      maintenance_until: maintenanceEnd(windows, Number(site.id), now)?.toISOString() ?? null,
    })),
    summary: {
      total: sites.length,
      limit: MAX_SITES,
      healthy: active.filter((site) => site.current_status === "healthy").length,
      activeIncidents: active.filter((site) => site.current_status === "down").length,
      averageLatency: latencies.length
        ? Math.round(latencies.reduce((total, value) => total + value, 0) / latencies.length)
        : null,
    },
    system: {
      lastRunAt,
      schedulerHealthy: lastRunAt !== null && Date.now() - new Date(lastRunAt).getTime() < HEARTBEAT_STALE_MS,
      emailConfigured: emailConfigured(context.env),
      alertChannels: channels.filter((channel) => channel.enabled).length,
      lateHeartbeats: heartbeats.filter((entry) => entry.currentStatus === "down").map((entry) => entry.name),
      regionsAvailable: Boolean(context.env.REGION_PROBE),
      encryptionConfigured: encryptionConfigured(context.env),
      warnings: warnings.map(({ id, kind, message, occurredAt }) => ({ id, kind, message, occurredAt })),
    },
  });
});

app.post("/api/notifications/test", async (context) => {
  const results = await sendTestAlert(context.env, context.var.repository);
  if (results.length === 0) {
    return context.json({ error: "Alerts have nowhere to go. Add a channel on the Alerts page or set up email" }, 400);
  }
  const failed = results.filter((result) => !result.ok);
  return failed.length === 0
    ? context.json({ delivered: results.map((result) => result.name) })
    : context.json(
        { error: failed.map((result) => `${result.name} did not accept the message: ${result.error ?? result.status}`).join(". ") },
        502,
      );
});

app.all("/api/*", (context) => context.json({ error: "Not found" }, 404));
app.all("*", (context) => context.env.ASSETS.fetch(context.req.raw));

export default {
  fetch: app.fetch,
  // Returning the promise (instead of waitUntil) records failed runs as failures in Cloudflare.
  scheduled: (controller: ScheduledController, env: Env) => runScheduled(env, controller.scheduledTime),
  queue: (batch: MessageBatch<MonitorQueueMessage>, env: Env) => runQueueBatch(batch, env),
};

export { app, RegionProbe, runQueueBatch, runScheduled };

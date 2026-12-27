import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { HTTPException } from "hono/http-exception";
import { secureHeaders } from "hono/secure-headers";
import { D1Repository, MAX_SITES } from "./db/repository";
import { createSessionToken, verifyPassword, verifySessionToken } from "./domain/auth";
import { authConfigProblems, emailConfigured, encryptionConfigured, sessionSigningKey } from "./domain/config";
import { LimitError } from "./domain/errors";
import { isAllowedMutationOrigin } from "./domain/security";
import { createChannelsRoutes } from "./routes/channels";
import { createChecksRoutes } from "./routes/checks";
import { createHeartbeatsRoutes, createPingRoutes } from "./routes/heartbeats";
import { createJourneysRoutes } from "./routes/journeys";
import { createSitesRoutes } from "./routes/sites";
import { runQueueBatch, runScheduled } from "./scheduled";
import { sendTestAlert } from "./services/alert-delivery";
import type { MonitorQueueMessage } from "./services/scheduler";
import type { Env } from "./types";

const SESSION_TTL_SECONDS = 60 * 60 * 24 * 7;
const LOGIN_LIMIT = { limit: 10, windowMs: 15 * 60_000 };
const HEARTBEAT_STALE_MS = 5 * 60_000;

type Variables = { repository: D1Repository };
const app = new Hono<{ Bindings: Env; Variables: Variables }>();

app.onError((error, context) => {
  if (error instanceof HTTPException) return context.json({ error: error.message }, error.status);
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

app.use("/api/*", secureHeaders({ xFrameOptions: "DENY", referrerPolicy: "no-referrer" }));
app.use(
  "/api/*",
  bodyLimit({
    maxSize: 256 * 1024,
    onError: (context) => context.json({ error: "Request body is too large" }, 413),
  }),
);
app.use("/api/*", async (context, next) => {
  context.header("cache-control", "no-store");
  if (!["GET", "HEAD", "OPTIONS"].includes(context.req.method) && !isAllowedMutationOrigin(context.req.raw)) {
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

app.use("/api/*", async (context, next) => {
  const problems = authConfigProblems(context.env);
  if (problems.length === 0) return next();
  console.error("Beacon is not configured", { problems });
  return context.json({ error: `Beacon is not configured: ${problems.join("; ")}` }, 503);
});

app.post("/api/auth/login", async (context) => {
  const body = await context.req.json<{ password?: unknown } | null>();
  const password = body?.password;
  if (typeof password !== "string" || password.length === 0 || password.length > 1024) {
    return context.json({ error: "Invalid password" }, 401);
  }
  const client = context.req.header("cf-connecting-ip") ?? "local";
  const retryAfter = await context.var.repository.consumeLoginAttempt(client, LOGIN_LIMIT);
  if (retryAfter > 0) {
    context.header("retry-after", String(retryAfter));
    return context.json(
      { error: `Too many attempts. Try again in ${Math.ceil(retryAfter / 60)} minute(s).` },
      429,
    );
  }
  if (!(await verifyPassword(password, context.env.ADMIN_PASSWORD_HASH))) {
    return context.json({ error: "Invalid password" }, 401);
  }
  await context.var.repository.clearLoginAttempts(client);
  setCookie(
    context,
    "beacon_session",
    await createSessionToken(sessionSigningKey(context.env), new Date(), SESSION_TTL_SECONDS),
    {
      httpOnly: true,
      secure: new URL(context.req.url).protocol === "https:",
      sameSite: "Strict",
      path: "/",
      maxAge: SESSION_TTL_SECONDS,
    },
  );
  return context.json({ authenticated: true });
});

app.use("/api/*", async (context, next) => {
  const token = getCookie(context, "beacon_session");
  if (!token || !(await verifySessionToken(token, sessionSigningKey(context.env)))) {
    return context.json({ error: "Unauthorized" }, 401);
  }
  return next();
});

app.get("/api/auth/session", (context) => context.json({ authenticated: true }));
app.post("/api/auth/logout", (context) => {
  deleteCookie(context, "beacon_session", { path: "/" });
  return context.json({ authenticated: false });
});

app.route("/api/sites", createSitesRoutes());
app.route("/api/sites/:siteId/checks", createChecksRoutes());
app.route("/api/sites/:siteId/journeys", createJourneysRoutes());
app.route("/api/channels", createChannelsRoutes());
app.route("/api/heartbeats", createHeartbeatsRoutes());

app.get("/api/dashboard", async (context) => {
  const [sites, lastRunAt, warnings, channels, heartbeats] = await Promise.all([
    context.var.repository.listSites() as Promise<Array<Record<string, unknown>>>,
    context.var.repository.getHeartbeat(),
    context.var.repository.listGlobalWarnings(),
    context.var.repository.listAlertChannels(),
    context.var.repository.listEnabledHeartbeats(),
  ]);
  const active = sites.filter((site) => site.enabled);
  const latencies = active
    .map((site) => site.average_latency_ms)
    .filter((value): value is number => typeof value === "number");
  return context.json({
    sites,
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

export { app, runQueueBatch, runScheduled };

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { app } from "../src/worker";
import { createPasswordHash } from "../src/worker/domain/auth";
import { decryptSecretJson, importEncryptionKey } from "../src/worker/domain/crypto";
import type { Env } from "../src/worker/types";
import { createDatabase } from "./support/database";

const password = "correct horse battery staple";
let env: Env;
let dispose: () => Promise<void>;

beforeAll(async () => {
  const created = await createDatabase();
  dispose = created.dispose;
  env = {
    ADMIN_PASSWORD_HASH: await createPasswordHash(password, new Uint8Array(16).fill(9)),
    SESSION_SECRET: "a-secret-long-enough-for-test-signatures",
    ENCRYPTION_KEY: "0123456789abcdef0123456789abcdef",
    DB: created.database,
    ASSETS: { fetch: async () => new Response("asset") } as unknown as Fetcher,
    RESEND_API_KEY: "",
    ALERT_EMAIL: "",
    ALERT_FROM: "",
  };
});
afterAll(() => dispose());
beforeEach(async () => {
  await env.DB.batch(["login_attempts", "sites", "system_state", "alert_channels", "heartbeats", "notifications", "operational_warnings"].map((t) => env.DB.prepare(`DELETE FROM ${t}`)));
  vi.stubGlobal("fetch", vi.fn(async () => new Response("ok")));
});

function send(path: string, init: { method?: string; body?: unknown; cookie?: string; headers?: Record<string, string> } = {}, target = env) {
  return app.request(
    `https://beacon.test${path}`,
    {
      method: init.method ?? "GET",
      headers: {
        "content-type": "application/json",
        ...(init.cookie ? { cookie: init.cookie } : {}),
        ...init.headers,
      },
      body: init.body === undefined ? undefined : typeof init.body === "string" ? init.body : JSON.stringify(init.body),
    },
    target,
  );
}

async function login(target = env): Promise<string> {
  const response = await send("/api/auth/login", { method: "POST", body: { password } }, target);
  expect(response.status).toBe(200);
  return response.headers.get("set-cookie")!.split(";")[0];
}

describe("authentication API", () => {
  it("rejects a bad password and creates a secure session for a good one", async () => {
    expect((await send("/api/auth/login", { method: "POST", body: { password: "wrong" } })).status).toBe(401);
    const accepted = await send("/api/auth/login", { method: "POST", body: { password } });
    const cookie = accepted.headers.get("set-cookie");
    expect(accepted.status).toBe(200);
    expect(cookie).toContain("HttpOnly");
    expect(cookie).toContain("Secure");
    expect(cookie).toContain("SameSite=Strict");
  });

  it("locks a client out after repeated failures without affecting others", async () => {
    const attempt = (ip: string, value: string) =>
      send("/api/auth/login", { method: "POST", body: { password: value }, headers: { "cf-connecting-ip": ip } });
    for (let index = 0; index < 10; index += 1) expect((await attempt("192.0.2.1", "wrong")).status).toBe(401);
    const blocked = await attempt("192.0.2.1", password);
    expect(blocked.status).toBe(429);
    expect(Number(blocked.headers.get("retry-after"))).toBeGreaterThan(0);
    expect((await attempt("192.0.2.2", password)).status).toBe(200);
  });

  it("fails closed when secrets are missing or still placeholders", async () => {
    for (const patch of [{ SESSION_SECRET: "replace-with-at-least-32-random-characters" }, { SESSION_SECRET: "" }, { ADMIN_PASSWORD_HASH: "pbkdf2-sha256$210000$a$b" }]) {
      const response = await send("/api/auth/login", { method: "POST", body: { password } }, { ...env, ...patch });
      expect(response.status).toBe(503);
    }
  });

  it("invalidates sessions when the admin password changes", async () => {
    const cookie = await login();
    expect((await send("/api/auth/session", { cookie })).status).toBe(200);
    const rotated = { ...env, ADMIN_PASSWORD_HASH: await createPasswordHash("another long password") };
    expect((await send("/api/auth/session", { cookie }, rotated)).status).toBe(401);
  });

  it("requires a session everywhere except health and login", async () => {
    for (const path of ["/api/dashboard", "/api/sites", "/api/sites/1", "/api/unknown"]) {
      expect((await send(path)).status).toBe(401);
    }
  });
});

describe("request handling", () => {
  it("returns JSON errors for malformed, foreign, oversized and unknown requests", async () => {
    const cookie = await login();
    expect((await send("/api/sites", { method: "POST", body: "{", cookie })).status).toBe(400);
    expect((await send("/api/sites", { method: "POST", body: "null", cookie })).status).toBe(400);
    for (const origin of ["https://evil.test", "null"]) {
      expect((await send("/api/sites", { method: "POST", body: {}, cookie, headers: { origin } })).status).toBe(403);
    }
    expect((await send("/api/sites", { method: "POST", body: "x".repeat(300_000), cookie })).status).toBe(413);
    expect((await send("/api/sites/abc", { cookie })).status).toBe(400);
    expect((await send("/api/sites/999", { cookie })).status).toBe(404);
    const unknown = await send("/api/nope", { cookie });
    expect(unknown.status).toBe(404);
    expect(unknown.headers.get("content-type")).toContain("application/json");
    expect(unknown.headers.get("cache-control")).toBe("no-store");
  });

  it("reports scheduler liveness on the public health endpoint", async () => {
    expect((await send("/api/health")).status).toBe(503);
    const beat = (at: Date) =>
      env.DB.prepare("INSERT OR REPLACE INTO system_state (key, value) VALUES ('scheduler_heartbeat', ?1)").bind(at.toISOString()).run();
    await beat(new Date());
    expect((await send("/api/health")).status).toBe(200);
    await beat(new Date(Date.now() - 10 * 60_000));
    const stalled = await send("/api/health");
    expect(stalled.status).toBe(503);
    await expect(stalled.json()).resolves.toMatchObject({ status: "stalled" });
  });
});

describe("site lifecycle", () => {
  it("creates, reads, edits, pauses and deletes a site", async () => {
    const cookie = await login();
    const created = await send("/api/sites", {
      method: "POST",
      cookie,
      body: { name: "Shop", primaryUrl: "https://shop.example", discoveryEnabled: false },
    });
    expect(created.status).toBe(201);
    const { site } = (await created.json()) as { site: { id: number } };

    const dashboard = (await (await send("/api/dashboard", { cookie })).json()) as {
      sites: Array<{ recent_latency: number[] }>;
      system: unknown;
    };
    expect(dashboard.sites[0]).toMatchObject({ name: "Shop", current_status: "healthy", uptime30d: 100, check_count: 1 });
    expect(dashboard.sites[0].recent_latency).toHaveLength(1);
    expect(dashboard.system).toMatchObject({ emailConfigured: false, schedulerHealthy: false });

    const moved = await send(`/api/sites/${site.id}`, {
      method: "PUT",
      cookie,
      body: { name: "Store", primaryUrl: "https://store.example", sandboxHosts: [] },
    });
    expect(moved.status).toBe(200);
    const detail = (await (await send(`/api/sites/${site.id}`, { cookie })).json()) as {
      checks: Array<{ id: number }>;
      daily: unknown;
    };
    expect(detail.checks[0]).toMatchObject({ kind: "primary", url: "https://store.example/", name: "Store" });
    expect(detail.daily).toEqual([expect.objectContaining({ total: 1, up: 1 })]);

    expect((await send(`/api/sites/${site.id}/checks/${detail.checks[0].id}`, { method: "DELETE", cookie })).status).toBe(409);
    expect((await send(`/api/sites/${site.id}/enabled`, { method: "PATCH", cookie, body: { enabled: "no" } })).status).toBe(400);
    expect((await send(`/api/sites/${site.id}/enabled`, { method: "PATCH", cookie, body: { enabled: false } })).status).toBe(200);
    expect((await send(`/api/sites/${site.id}`, { method: "DELETE", cookie })).status).toBe(204);
    expect((await send(`/api/sites/${site.id}`, { cookie })).status).toBe(404);
  });

  it("stores API credentials encrypted, keeps them on edit and removes them on request", async () => {
    const cookie = await login();
    const { site } = (await (
      await send("/api/sites", { method: "POST", cookie, body: { name: "Shop", primaryUrl: "https://shop.example", discoveryEnabled: false } })
    ).json()) as { site: { id: number } };
    const base = { name: "Orders", url: "https://shop.example/orders" };
    const path = `/api/sites/${site.id}/checks`;
    const auth = { type: "bearer", token: "super-secret-token" };

    const withoutKey = await send(path, { method: "POST", cookie, body: { ...base, auth } }, { ...env, ENCRYPTION_KEY: undefined });
    expect(withoutKey.status).toBe(400);
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM http_checks WHERE kind = 'manual'").first("n"))).toBe(0);

    const created = (await (await send(path, { method: "POST", cookie, body: { ...base, auth } })).json()) as { check: { id: number } };
    const envelope = await env.DB.prepare("SELECT envelope_json FROM http_check_secrets").first<string>("envelope_json");
    expect(envelope).not.toContain("super-secret-token");
    expect(await (await send(`/api/sites/${site.id}`, { cookie })).text()).not.toContain("super-secret-token");

    const edit = (body: object) => send(`${path}/${created.check.id}`, { method: "PUT", cookie, body: { ...base, ...body } });
    await expect((await edit({})).json()).resolves.toMatchObject({ credentialsConfigured: true });
    await expect((await edit({ auth: { type: "none" } })).json()).resolves.toMatchObject({ credentialsConfigured: false });
    expect((await send(`${path}/9999`, { method: "PUT", cookie, body: base })).status).toBe(404);
    expect((await send("/api/sites/9999/checks", { method: "POST", cookie, body: base })).status).toBe(404);
  });
});

describe("editing", () => {
  const newSite = async (cookie: string, sandboxHosts: string[] = []) =>
    ((await (
      await send("/api/sites", { method: "POST", cookie, body: { name: "Shop", primaryUrl: "https://shop.example", discoveryEnabled: false, sandboxHosts } })
    ).json()) as { site: { id: number } }).site.id;

  it("never sends saved API credentials to a different host", async () => {
    const cookie = await login();
    const siteId = await newSite(cookie);
    const base = { name: "Orders", url: "https://shop.example/orders" };
    const auth = { type: "bearer", token: "super-secret-token" };
    const { check } = (await (await send(`/api/sites/${siteId}/checks`, { method: "POST", cookie, body: { ...base, auth } })).json()) as { check: { id: number } };
    const edit = (body: object, site = siteId) => send(`/api/sites/${site}/checks/${check.id}`, { method: "PUT", cookie, body: { ...base, ...body } });

    expect((await edit({ url: "https://shop.example/v2" })).status).toBe(200);
    expect((await edit({ url: "https://other.example/orders" })).status).toBe(400);
    expect((await edit({ url: "https://other.example/orders", auth })).status).toBe(200);
    expect((await edit({}, siteId + 1)).status).toBe(404);

    const detail = (await (await send(`/api/sites/${siteId}`, { cookie })).json()) as { checks: Array<{ id: number; kind: string; credentialsConfigured: boolean }> };
    expect(detail.checks.map((entry) => [entry.kind, entry.credentialsConfigured])).toEqual([["primary", false], ["manual", true]]);
    const primary = detail.checks[0].id;
    expect((await send(`/api/sites/${siteId}/checks/${primary}`, { method: "PUT", cookie, body: base })).status).toBe(404);
  });

  it("keeps, replaces and removes individual journey secrets", async () => {
    const cookie = await login();
    const siteId = await newSite(cookie, ["sandbox.shop.example"]);
    const path = `/api/sites/${siteId}/journeys`;
    const fill = (secretKey: string) => ({ type: "fill", locator: { strategy: "label", value: secretKey }, secretKey });
    const start = { type: "navigate", url: "https://sandbox.shop.example/" };
    const save = (url: string, method: string, steps: object[], secrets = {}) => send(url, { method, cookie, body: { name: "Login", steps, secrets } });
    const stored = async () => {
      const envelope = await env.DB.prepare("SELECT envelope_json FROM journey_secrets").first<string>("envelope_json");
      return envelope && decryptSecretJson(JSON.parse(envelope), await importEncryptionKey(env.ENCRYPTION_KEY!));
    };

    expect((await save(path, "POST", [start, fill("user")])).status).toBe(400);
    const { journey } = (await (await save(path, "POST", [start, fill("user"), fill("pass")], { user: "u", pass: "p" })).json()) as { journey: { id: number } };
    const url = `${path}/${journey.id}`;

    expect((await save(url, "PUT", [start, fill("user"), fill("pass")], { pass: "p2" })).status).toBe(200);
    expect(await stored()).toEqual({ user: "u", pass: "p2" });
    expect((await save(url, "PUT", [start, fill("other")])).status).toBe(400);
    expect((await save(url, "PUT", [start, fill("pass")])).status).toBe(200);
    expect(await stored()).toEqual({ pass: "p2" });
    await expect((await save(url, "PUT", [start])).json()).resolves.toMatchObject({ secretsConfigured: false });
    expect(await stored()).toBeNull();
    expect((await save(`${path}/9999`, "PUT", [start])).status).toBe(404);
  });
});

describe("alert channels API", () => {
  const url = "https://hooks.slack.com/services/T0/B0/very-secret";

  it("stores the address encrypted and never returns it", async () => {
    const cookie = await login();
    const body = { kind: "slack", name: "Ops", url };
    expect((await send("/api/channels", { method: "POST", cookie, body }, { ...env, ENCRYPTION_KEY: undefined })).status).toBe(400);
    expect((await send("/api/channels", { method: "POST", cookie, body: { ...body, url: undefined } })).status).toBe(400);
    expect((await send("/api/channels", { method: "POST", body })).status).toBe(401);
    const created = await send("/api/channels", { method: "POST", cookie, body });
    expect(created.status).toBe(201);
    const { id } = (await created.json()) as { id: number };
    const renamed = await send(`/api/channels/${id}`, { method: "PUT", cookie, body: { name: "On call" } });
    await expect(renamed.json()).resolves.toMatchObject({ name: "On call", host: "hooks.slack.com" });
    expect(await (await send("/api/channels", { cookie })).text()).not.toMatch(/very-secret|envelope/);
    expect(JSON.stringify(await env.DB.prepare("SELECT * FROM alert_channels").all())).not.toContain("very-secret");

    expect((await send(`/api/channels/${id}/test`, { method: "POST", cookie })).status).toBe(200);
    expect(vi.mocked(fetch)).toHaveBeenLastCalledWith(url, expect.objectContaining({ method: "POST" }));
    vi.stubGlobal("fetch", vi.fn(async () => new Response("no_service", { status: 404 })));
    const refused = await send("/api/notifications/test", { method: "POST", cookie });
    expect(refused.status).toBe(502);
    expect(await refused.text()).toContain("On call did not accept the message: HTTP 404: no_service");
    for (let index = 1; index < 5; index += 1) await send("/api/channels", { method: "POST", cookie, body });
    expect((await send("/api/channels", { method: "POST", cookie, body })).status).toBe(409);
    expect((await send(`/api/channels/${id}`, { method: "DELETE", cookie })).status).toBe(204);
  });

  it("explains a test without any destination", async () => {
    expect((await send("/api/notifications/test", { method: "POST", cookie: await login() })).status).toBe(400);
  });
});

describe("heartbeats API", () => {
  it("accepts pings without a session and tracks failure and recovery", async () => {
    const cookie = await login();
    expect((await send("/api/heartbeats")).status).toBe(401);
    expect((await send("/api/heartbeats", { method: "POST", cookie, body: { name: "Backup" } })).status).toBe(400);
    const created = await send("/api/heartbeats", { method: "POST", cookie, body: { name: "Backup", periodSeconds: 3600, graceSeconds: 60 } });
    const { id, token } = (await created.json()) as { id: number; token: string };
    const status = async () =>
      ((await (await send("/api/heartbeats", { cookie })).json()) as { heartbeats: Array<{ currentStatus: string; events: Array<{ kind: string }> }> }).heartbeats[0];

    expect((await status()).currentStatus).toBe("unknown");
    expect((await send(`/api/ping/${token}`)).status).toBe(200);
    expect((await status()).currentStatus).toBe("healthy");
    // Jobs often post their whole log, from anywhere.
    const failed = await send(`/api/ping/${token}/fail`, { method: "POST", body: "x".repeat(300_000), headers: { origin: "https://ci.example" } });
    expect(failed.status).toBe(200);
    const dashboard = (await (await send("/api/dashboard", { cookie })).json()) as { system: { lateHeartbeats: string[] } };
    expect(dashboard.system.lateHeartbeats).toEqual(["Backup"]);
    await send(`/api/ping/${token}`, { method: "HEAD" });
    expect((await status()).events.map((event) => event.kind)).toEqual(["recovered", "failed"]);
    expect((await env.DB.prepare("SELECT kind FROM notifications ORDER BY id").all()).results).toEqual([{ kind: "down" }, { kind: "recovery" }]);

    for (const path of ["nope", "0".repeat(48)]) expect((await send(`/api/ping/${path}`)).status).toBe(404);
    expect((await send(`/api/heartbeats/${id}`, { method: "PUT", cookie, body: { name: "Dump", periodSeconds: 7200, graceSeconds: 60 } })).status).toBe(200);
    expect((await send(`/api/heartbeats/${id}/enabled`, { method: "PATCH", cookie, body: { enabled: false } })).status).toBe(200);
    expect((await status()).currentStatus).toBe("unknown");
    expect((await send(`/api/heartbeats/${id}`, { method: "DELETE", cookie })).status).toBe(204);
    expect((await send(`/api/ping/${token}`)).status).toBe(404);
  });
});

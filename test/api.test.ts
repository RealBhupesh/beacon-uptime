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
  await env.DB.batch(["login_attempts", "sites", "system_state", "alert_channels", "heartbeats", "notifications", "operational_warnings", "journey_evidence", "maintenance_windows", "users", "api_keys", "audit_log"].map((t) => env.DB.prepare(`DELETE FROM ${t}`)));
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

const json = async <T = Record<string, never>>(response: Response) => (await response.json()) as T;
const addSite = async (cookie: string, name = "Shop") =>
  json<{ site: { id: number } }>(await send("/api/sites", { method: "POST", cookie, body: { name, primaryUrl: `https://${name.toLowerCase()}.example`, discoveryEnabled: false } }));

describe("team and API keys", () => {
  const member = { username: "ada", name: "Ada", role: "viewer", password: "a long enough password" };
  const signIn = async (username: string, secret: string) => {
    const response = await send("/api/auth/login", { method: "POST", body: { username, password: secret } });
    return { status: response.status, cookie: response.headers.get("set-cookie")?.split(";")[0] };
  };

  it("lets viewers look but not change anything, and applies changes at once", async () => {
    const owner = await login();
    const created = await json<{ id: number }>(await send("/api/access/users", { method: "POST", cookie: owner, body: member }));
    expect(JSON.stringify(created)).not.toContain("pbkdf2");
    await send("/api/heartbeats", { method: "POST", cookie: owner, body: { name: "Backup", periodSeconds: 3600, graceSeconds: 60 } });
    expect((await signIn("ada", "wrong")).status).toBe(401);
    const { cookie } = await signIn("Ada", member.password);
    expect(await json(await send("/api/auth/session", { cookie }))).toMatchObject({ user: { kind: "user", name: "Ada", role: "viewer" } });
    expect((await send("/api/dashboard", { cookie })).status).toBe(200);
    expect((await json<{ heartbeats: Array<{ token: null }> }>(await send("/api/heartbeats", { cookie }))).heartbeats[0].token).toBeNull();
    for (const [method, path] of [["POST", "/api/sites"], ["DELETE", "/api/heartbeats/1"], ["GET", "/api/access/users"], ["GET", "/api/access/activity"], ["POST", "/api/export"], ["POST", "/api/import"]]) {
      expect((await send(path, { method, cookie, body: method === "GET" ? undefined : {} })).status, `${method} ${path}`).toBe(403);
    }
    await send(`/api/access/users/${created.id}`, { method: "PUT", cookie: owner, body: { role: "admin" } });
    await addSite(cookie!);
    await send(`/api/access/users/${created.id}`, { method: "PUT", cookie: owner, body: { enabled: false } });
    expect((await send("/api/dashboard", { cookie })).status).toBe(401);
    expect((await signIn("ada", member.password)).status).toBe(401);
    const { entries } = await json<{ entries: Array<{ actor: string; action: string; target: string | null }> }>(await send("/api/access/activity", { cookie: owner }));
    expect(entries.map(({ actor, action, target }) => `${actor}: ${action} ${target ?? ""}`.trim())).toEqual([
      "Owner: Changed team member Ada", "Ada: Added site Shop", "Owner: Changed team member Ada", "Ada: Signed in",
      "Owner: Added heartbeat Backup", "Owner: Added team member Ada", "Owner: Signed in",
    ]);
  });

  it("signs other devices out when a password changes", async () => {
    const owner = await login();
    await send("/api/access/users", { method: "POST", cookie: owner, body: member });
    const first = (await signIn("ada", member.password)).cookie;
    const second = (await signIn("ada", member.password)).cookie;
    const change = (current: string) => send("/api/auth/password", { method: "POST", cookie: first, body: { current, password: "another long password" } });
    expect((await change("wrong")).status).toBe(400);
    const changed = await change(member.password);
    expect(changed.status).toBe(200);
    expect((await send("/api/dashboard", { cookie: second })).status).toBe(401);
    expect((await send("/api/dashboard", { cookie: changed.headers.get("set-cookie")!.split(";")[0] })).status).toBe(200);
  });

  it("protects admins from locking themselves out", async () => {
    const owner = await login();
    const { id } = await json<{ id: number }>(await send("/api/access/users", { method: "POST", cookie: owner, body: { ...member, role: "admin" } }));
    const { cookie } = await signIn("ada", member.password);
    expect((await send(`/api/access/users/${id}`, { method: "DELETE", cookie })).status).toBe(400);
    expect((await send(`/api/access/users/${id}`, { method: "PUT", cookie, body: { role: "viewer" } })).status).toBe(400);
    expect((await send("/api/access/users", { method: "POST", cookie, body: member })).status).toBe(409);
    expect((await send("/api/access/users", { method: "POST", cookie, body: { ...member, username: "owner" } })).status).toBe(400);
  });

  it("creates monitors with an API key that cannot manage people or itself", async () => {
    const owner = await login();
    const { key, id } = await json<{ key: string; id: number }>(await send("/api/access/keys", { method: "POST", cookie: owner, body: { name: "CI", role: "admin" } }));
    expect(key).toMatch(/^bcn_[0-9a-f]{48}$/);
    expect(JSON.stringify(await json(await send("/api/access/keys", { cookie: owner })))).not.toContain(key);
    expect((await env.DB.prepare("SELECT key_hash FROM api_keys").first<string>("key_hash"))).not.toContain(key);
    const headers = { authorization: `Bearer ${key}` };
    expect((await send("/api/sites", { method: "POST", headers, body: { name: "Api", primaryUrl: "https://api.example", discoveryEnabled: false } })).status).toBe(201);
    for (const path of ["/api/access/keys", "/api/access/users", "/api/access/activity"]) expect((await send(path, { headers })).status).toBe(403);
    expect((await send("/api/export", { method: "POST", headers, body: {} })).status).toBe(403);
    expect((await send("/api/sites", { headers: { authorization: `Bearer ${key.slice(0, -1)}x` } })).status).toBe(401);
    await send(`/api/access/keys/${id}`, { method: "DELETE", cookie: owner });
    expect((await send("/api/sites", { headers })).status).toBe(401);
  });
});

describe("status page", () => {
  it("shows chosen sites only, without addresses or failure details", async () => {
    const cookie = await login();
    expect((await send("/api/status")).status).toBe(404);
    const shop = await addSite(cookie);
    await addSite(cookie, "Secret");
    vi.stubGlobal("fetch", vi.fn(async () => new Response("", { status: 503 })));
    const now = new Date().toISOString();
    const incident = await env.DB.prepare(
      "INSERT INTO site_incidents (site_id, opened_at, latest_failure_at, cause, opening_message) VALUES (?1, ?2, ?2, 'db password wrong', 'internal detail') RETURNING id",
    ).bind(shop.site.id, now).first<number>("id");
    await env.DB.prepare("UPDATE sites SET current_status = 'down' WHERE id = ?1").bind(shop.site.id).run();
    const note = (body: string, isPublic: boolean) => send(`/api/incidents/${incident}/notes`, { method: "POST", cookie, body: { body, public: isPublic } });
    expect((await note("We are on it", true)).status).toBe(201);
    await note("Caused by Bob", false);
    await send(`/api/incidents/${incident}/cause`, { method: "PUT", cookie, body: { rootCause: "Expired credential" } });
    await send(`/api/incidents/${incident}/acknowledge`, { method: "POST", cookie, body: { acknowledged: true } });
    await send("/api/settings/status-page", { method: "PUT", cookie, body: { enabled: true, title: "Acme status", siteIds: [shop.site.id] } });

    const response = await send("/api/status");
    const text = await response.text();
    expect(JSON.parse(text)).toMatchObject({
      title: "Acme status", overall: "outage", sites: [{ name: "Shop", status: "outage" }],
      incidents: [{ site: "Shop", closedAt: null, updates: [{ body: "We are on it" }] }],
    });
    expect(text).not.toMatch(/Secret|https?:|password|internal|Bob|Expired|Owner/);

    const detail = await json<{ incidents: Array<Record<string, unknown>> }>(await send(`/api/sites/${shop.site.id}`, { cookie }));
    expect(detail.incidents[0]).toMatchObject({ acknowledged_by: "Owner", root_cause: "Expired credential", notes: [{ body: "We are on it" }, { body: "Caused by Bob" }] });

    await send("/api/settings/status-page", { method: "PUT", cookie, body: { enabled: false } });
    expect((await send("/api/status")).status).toBe(404);
    expect((await note("", true)).status).toBe(400);
    expect((await send("/api/incidents/99999/notes", { method: "POST", cookie, body: { body: "x" } })).status).toBe(404);
  });

  it("announces maintenance", async () => {
    const cookie = await login();
    const shop = await addSite(cookie);
    await send("/api/settings/status-page", { method: "PUT", cookie, body: { enabled: true, siteIds: [shop.site.id] } });
    const startLocal = new Date(Date.now() - 60_000).toISOString().slice(0, 16);
    const created = await send("/api/maintenance", { method: "POST", cookie, body: { name: "Upgrade", siteIds: [shop.site.id], startLocal, timeZone: "UTC", durationMinutes: 60 } });
    expect(created.status).toBe(201);
    expect(await json(await send("/api/status"))).toMatchObject({ overall: "maintenance", maintenance: [{ name: "Upgrade", sites: ["Shop"], startsAt: null }] });
    expect(await json(await send("/api/dashboard", { cookie }))).toMatchObject({ sites: [{ maintenance_until: expect.any(String) }] });
    expect((await send("/api/maintenance", { method: "POST", cookie, body: { name: "Upgrade", siteIds: [], startLocal, timeZone: "UTC", durationMinutes: 60 } })).status).toBe(400);
  });
});

describe("rules, evidence and site options", () => {
  it("saves channel, email and workspace rules", async () => {
    const cookie = await login();
    const channel = await json<{ id: number }>(await send("/api/channels", { method: "POST", cookie, body: { kind: "webhook", name: "Ops", url: "https://hook.example/x" } }));
    const quiet = { start: "22:00", end: "07:00", timeZone: "Europe/Berlin" };
    expect((await send(`/api/channels/${channel.id}/rules`, { method: "PUT", cookie, body: { siteIds: [1], quiet } })).status).toBe(200);
    expect((await send("/api/channels/email/rules", { method: "PUT", cookie, body: { jobs: false } })).status).toBe(200);
    expect(await json(await send("/api/channels", { cookie }))).toMatchObject({ channels: [{ rules: { siteIds: [1], quiet } }], email: { rules: { jobs: false, siteIds: null } } });
    expect((await send(`/api/channels/${channel.id}/rules`, { method: "PUT", cookie, body: { quiet: { ...quiet, start: "25:00" } } })).status).toBe(400);
    expect((await send("/api/settings/alerts", { method: "PUT", cookie, body: { reminderMinutes: 1 } })).status).toBe(400);
    expect((await send("/api/settings/alerts", { method: "PUT", cookie, body: { reminderMinutes: 60 } })).status).toBe(200);
    expect(await json(await send("/api/settings/alerts", { cookie }))).toMatchObject({ reminderMinutes: 60, summary: { enabled: false } });
  });

  it("serves stored evidence only to signed-in users and only for the right site", async () => {
    const cookie = await login();
    vi.stubGlobal("fetch", vi.fn(async () => new Response('{"error":"boom","token":"abc"}', { status: 500 })));
    const { site } = await addSite(cookie);
    const { id } = (await env.DB.prepare("SELECT id FROM http_check_results").first<{ id: number }>())!;
    const evidence = await json<{ excerpt: string }>(await send(`/api/sites/${site.id}/results/${id}`, { cookie }));
    expect(evidence.excerpt).toBe('{"error":"boom","token":"[REDACTED]"}');
    expect((await send(`/api/sites/${site.id + 1}/results/${id}`, { cookie })).status).toBe(404);
    expect((await send("/api/evidence/1")).status).toBe(401);
    expect((await send("/api/evidence/1", { cookie })).status).toBe(404);
  });

  it("keeps site options that are left out and rejects unknown regions", async () => {
    const cookie = await login();
    const { site } = await addSite(cookie);
    const base = { name: "Shop", primaryUrl: "https://shop.example/" };
    const put = (body: object) => send(`/api/sites/${site.id}`, { method: "PUT", cookie, body: { ...base, ...body } });
    expect((await put({ regions: ["weur", "weur"], slowFactor: 0, dnsAddresses: true })).status).toBe(200);
    expect(await json(await put({}))).toMatchObject({ regionsJson: '["weur"]', slowFactor: 0, dnsAddresses: true });
    expect((await put({ regions: ["moon"] })).status).toBe(400);
    expect((await put({ slowFactor: 1 })).status).toBe(400);
  });
});

describe("backup", () => {
  const passphrase = "a passphrase for moving";
  async function fill(cookie: string) {
    const { site } = await addSite(cookie);
    const sandboxed = { name: "Shop", primaryUrl: "https://shop.example/", sandboxHosts: ["sandbox.shop.example"], regions: ["weur"] };
    await send(`/api/sites/${site.id}`, { method: "PUT", cookie, body: sandboxed });
    await send(`/api/sites/${site.id}/checks`, { method: "POST", cookie, body: { name: "Orders", url: "https://shop.example/api", auth: { type: "bearer", token: "tok_secret" } } });
    await send(`/api/sites/${site.id}/journeys`, { method: "POST", cookie, body: {
      name: "Checkout", secrets: { card: "4242424242424242" },
      steps: [{ type: "navigate", url: "https://sandbox.shop.example/" }, { type: "fill", locator: { strategy: "label", value: "Card" }, secretKey: "card" }],
    } });
    const channel = await json<{ id: number }>(await send("/api/channels", { method: "POST", cookie, body: { kind: "webhook", name: "Ops", url: "https://hook.example/very-secret" } }));
    await send(`/api/channels/${channel.id}/rules`, { method: "PUT", cookie, body: { siteIds: [site.id] } });
    await send("/api/heartbeats", { method: "POST", cookie, body: { name: "Nightly", periodSeconds: 3600, graceSeconds: 60 } });
    await send("/api/maintenance", { method: "POST", cookie, body: { name: "Patch day", siteIds: [site.id], startLocal: "2026-06-01T02:00", timeZone: "UTC", durationMinutes: 60, repeat: "weekly" } });
    await send("/api/settings/status-page", { method: "PUT", cookie, body: { enabled: true, title: "Acme", siteIds: [site.id] } });
    return env.DB.prepare("SELECT token FROM heartbeats").first<string>("token");
  }
  const wipe = () => env.DB.batch(["sites", "alert_channels", "heartbeats", "maintenance_windows", "system_state"].map((table) => env.DB.prepare(`DELETE FROM ${table}`)));
  const exportWith = async (cookie: string, body: object) => (await send("/api/export", { method: "POST", cookie, body })).text();
  const importWith = (cookie: string, body: object, target = env) => send("/api/import", { method: "POST", cookie, body }, target);
  type Report = { created: Record<string, number>; notes: string[] };

  it("moves everything, credentials included, to a workspace with another key", async () => {
    const cookie = await login();
    const token = await fill(cookie);
    const file = await exportWith(cookie, { passphrase });
    expect(file).not.toMatch(/tok_secret|4242424242424242|very-secret/);
    expect(file).not.toContain(token);
    await wipe();
    expect((await importWith(cookie, { backup: JSON.parse(file), passphrase: "wrong passphrase" })).status).toBe(400);
    const target = { ...env, ENCRYPTION_KEY: "another-key-another-key-another-key" };
    const report = await json<Report>(await importWith(cookie, { backup: JSON.parse(file), passphrase }, target));
    expect(report.created).toEqual({ sites: 1, checks: 1, journeys: 1, heartbeats: 1, maintenance: 1, channels: 1 });
    expect(report.notes).toEqual(["The status page was imported but is not published. Turn it on when you are ready"]);
    expect(await env.DB.prepare("SELECT token FROM heartbeats").first("token")).toBe(token);
    const site = (await env.DB.prepare("SELECT id, regions_json, status_visible FROM sites").first<{ id: number }>())!;
    expect(site).toMatchObject({ regions_json: '["weur"]', status_visible: 1 });
    expect(await env.DB.prepare("SELECT json_extract(rules_json, '$.siteIds[0]') AS id FROM alert_channels").first("id")).toBe(site.id);
    const sealed = await env.DB.prepare("SELECT envelope_json FROM http_check_secrets").first<string>("envelope_json");
    expect(await decryptSecretJson(JSON.parse(sealed!), await importEncryptionKey(target.ENCRYPTION_KEY))).toMatchObject({ auth: { token: "tok_secret" } });
    // A second import changes nothing that is already here.
    const again = await json<Report>(await importWith(cookie, { backup: JSON.parse(file), passphrase }, target));
    expect(again.created).toMatchObject({ sites: 0, checks: 0, heartbeats: 0 });
  });

  it("pauses what needs credentials when they were not exported", async () => {
    const cookie = await login();
    await fill(cookie);
    const file = await exportWith(cookie, {});
    await wipe();
    const report = await json<Report>(await importWith(cookie, { backup: JSON.parse(file) }));
    expect(report.created).toMatchObject({ checks: 1, journeys: 1, channels: 0 });
    expect(report.notes.join(" ")).toMatch(/"Orders" is paused.*"Checkout" is paused.*"Nightly" has a new address.*"Ops" was not imported/);
    expect(await env.DB.prepare("SELECT enabled FROM http_checks WHERE name = 'Orders'").first("enabled")).toBe(0);
  });

  it("refuses foreign files and validates every item", async () => {
    const cookie = await login();
    expect((await importWith(cookie, { backup: { hello: 1 } })).status).toBe(400);
    const report = await json<Report>(await importWith(cookie, { backup: {
      format: "beacon-backup", version: 1, sites: [{ name: "Bad", primaryUrl: "http://169.254.169.254/" }, { name: "Good", primaryUrl: "https://good.example" }],
    } }));
    expect(report.created.sites).toBe(1);
    expect(report.notes).toEqual(['"Bad" was not imported: Target URL must resolve to a public host']);
    expect((await send("/api/export", { method: "POST", cookie, body: { passphrase: "short" } })).status).toBe(400);
  });
});

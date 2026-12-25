import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { app } from "../src/worker";
import { createPasswordHash } from "../src/worker/domain/auth";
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
  await env.DB.batch(["login_attempts", "sites", "system_state"].map((t) => env.DB.prepare(`DELETE FROM ${t}`)));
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

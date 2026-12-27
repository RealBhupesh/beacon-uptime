import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { filterSites, readFilter, writeFilter } from "../src/client/lib/site-filter";
import type { SiteSummary } from "../src/client/lib/api";
import { app } from "../src/worker";
import { D1Repository } from "../src/worker/db/repository";
import { createPasswordHash } from "../src/worker/domain/auth";
import { judgeSlowdown } from "../src/worker/domain/slowdown";
import { validateSiteInput } from "../src/worker/domain/validation";
import { createScheduler } from "../src/worker/scheduled";
import { executeDueChecks } from "../src/worker/services/check-executor";
import { detectSlowdowns } from "../src/worker/services/insights";
import type { Env } from "../src/worker/types";
import { applyMigration, createDatabase, migrationFiles } from "./support/database";

const password = "correct horse battery staple";
let env: Env;
let repository: D1Repository;
let dispose: () => Promise<void>;
let answer: (url: string) => number;
const start = Date.parse("2026-06-13T10:00:00.000Z");
const minute = (offset: number, seconds = 0) => new Date(start + offset * 60_000 + seconds * 1000);
const rows = async <T>(sql: string) => (await env.DB.prepare(sql).all<T>()).results;

beforeAll(async () => {
  const created = await createDatabase();
  dispose = created.dispose;
  repository = new D1Repository(created.database);
  env = {
    DB: created.database,
    ADMIN_PASSWORD_HASH: await createPasswordHash(password, new Uint8Array(16).fill(9)),
    SESSION_SECRET: "a-secret-long-enough-for-test-signatures",
    ENCRYPTION_KEY: "0123456789abcdef0123456789abcdef",
  } as Env;
});
afterAll(() => dispose());
beforeEach(async () => {
  await env.DB.batch(["sites", "leases", "notifications", "audit_log", "login_attempts", "system_state"].map((table) => env.DB.prepare(`DELETE FROM ${table}`)));
  answer = () => 200;
  vi.stubGlobal("fetch", vi.fn(async (input: string) => new Response("x", { status: answer(String(input)) })));
});

/** A site whose configuration is older than the made-up clock of these tests. */
async function site(name: string, checkIntervalMinutes: number) {
  const row = await repository.createSite({ name, primaryUrl: `https://${name.toLowerCase()}.example/`, checkIntervalMinutes });
  await env.DB.prepare("UPDATE http_checks SET updated_at = '2026-01-01T00:00:00.000Z' WHERE site_id = ?1").bind(row.id).run();
  return row;
}
/** One scheduled minute; a failure is confirmed without the usual wait. */
async function tick(at: Date) {
  const due = await repository.listDueHttpChecks(110, at);
  await executeDueChecks(repository, due, at, { fetch: (input, init) => fetch(input, init), confirmationDelayMs: 0 });
  return due.length;
}
const checkedMinutes = async (siteId: number) =>
  (await rows<{ at: string }>(`SELECT checked_at AS at FROM http_check_results r JOIN http_checks c ON c.id = r.check_id WHERE c.site_id = ${siteId} ORDER BY at`))
    .map(({ at }) => Math.floor((Date.parse(at) - start) / 60_000));

describe("check intervals", () => {
  it("spreads checks and runs each once per interval, on fixed minutes", async () => {
    const sites = await Promise.all(["A", "B", "C", "D", "E"].map((name) => site(name, 5)));
    const perMinute: number[] = [];
    for (let offset = 0; offset <= 20; offset += 1) perMinute.push(await tick(minute(offset)));
    expect(perMinute[0]).toBe(5);
    expect(perMinute.slice(5)).toEqual(Array(16).fill(1));
    const minutes = await checkedMinutes(sites[0].id);
    expect(minutes.slice(2).map((at, index) => at - minutes[index + 1])).toEqual(Array(minutes.length - 2).fill(5));
  });

  it("is not thrown off by a jittery clock or a missed run", async () => {
    const { id } = await site("Shop", 5);
    await tick(minute(0));
    // Late and early within the minute in turn, and never in minute 10 to 12.
    for (let offset = 1; offset <= 30; offset += 1) if (offset < 10 || offset > 12) await tick(minute(offset, offset % 2 ? 55 : 0));
    const minutes = await checkedMinutes(id);
    expect(Math.max(...minutes.slice(1).map((at, index) => at - minutes[index]))).toBeLessThanOrEqual(8);
    expect(minutes.length).toBeGreaterThanOrEqual(7);
  });

  it("checks a failing site every minute until it recovers, then settles back", async () => {
    const { id } = await site("Shop", 15);
    await repository.createHttpCheck({ siteId: id, kind: "manual", name: "API", url: "https://shop.example/api", createdAt: "2026", updatedAt: "2026-01-01" });
    await tick(minute(0));
    answer = (url) => (url.endsWith("/") ? 503 : 200);
    let failedAt = 0;
    for (let offset = 1; !failedAt; offset += 1) {
      await tick(minute(offset));
      if ((await repository.getSite(id))?.currentStatus === "down") failedAt = offset;
    }
    // Every check of the site, not only the broken one.
    expect(await tick(minute(failedAt + 1))).toBe(2);
    expect(await tick(minute(failedAt + 2))).toBe(2);
    answer = () => 200;
    expect(await tick(minute(failedAt + 3))).toBe(2);
    expect(await rows("SELECT kind FROM notifications ORDER BY id")).toEqual([{ kind: "down" }, { kind: "recovery" }]);
    let later = 0;
    for (let offset = failedAt + 4; offset < failedAt + 19; offset += 1) later += await tick(minute(offset));
    expect(later).toBe(2);
  });

  it("checks soon after resuming, editing or a new address, even if an old run finishes afterwards", async () => {
    const { id } = await site("Shop", 60);
    const now = new Date();
    const checkedAt = new Date(now.getTime() - 1000);
    const [{ check }] = await repository.getPrimaryCheck(id);
    const ran = () => env.DB.prepare("UPDATE http_checks SET last_checked_at = ?1, current_status = 'healthy', updated_at = '2026-01-01'").bind(checkedAt.toISOString()).run();
    const due = async () => (await repository.listDueHttpChecks(110, now)).length;
    await ran();
    expect(await due()).toBe(0);
    await repository.updateSite(id, { primaryUrl: "https://new.example/" });
    // The result of a request that was under way when the address changed.
    await env.DB.prepare("UPDATE http_checks SET last_checked_at = ?1").bind(checkedAt.toISOString()).run();
    expect(await due()).toBe(1);
    await ran();
    await repository.setSitesEnabled([id], false);
    expect(await due()).toBe(0);
    await repository.setSitesEnabled([id], true);
    expect(await due()).toBe(1);
    await ran();
    await repository.updateSite(id, { enabled: false });
    await repository.updateSite(id, { enabled: true });
    expect(await due()).toBe(1);
    await ran();
    await repository.updateHttpCheck(check.id, { assertionsJson: "[]" });
    expect(await due()).toBe(1);
  });

  it("still closes the incident of a paused site when nothing else is due", async () => {
    const { id } = await site("Shop", 60);
    answer = () => 503;
    await tick(minute(0));
    await repository.updateSite(id, { enabled: false });
    expect(await createScheduler(env).runMinute(minute(5))).toMatchObject({ direct: 0, skipped: false });
    expect(await repository.getOpenSiteIncident(id)).toBeNull();
  });

  it("measures uptime in minutes, so rechecking a failure does not exaggerate it", async () => {
    const { id } = await site("Shop", 15);
    const { check } = (await repository.getPrimaryCheck(id))[0];
    const record = (offset: number, state: "healthy" | "down") => repository.recordHttpCheckResult({
      checkId: check.id, checkedAt: minute(offset).toISOString(), runKey: `r${offset}`, manual: false, state, reason: "", message: "", statusCode: 200, latencyMs: 100,
    });
    const stats = () => rows("SELECT total, up, latency_total_ms AS latency FROM check_daily_stats");
    for (const offset of [0, 15, 30, 45]) await record(offset, "healthy");
    expect(await stats()).toEqual([{ total: 46, up: 46, latency: 4600 }]);
    for (let offset = 60; offset < 70; offset += 1) await record(offset, "down");
    await record(70, "healthy");
    await record(75, "healthy");
    // Ten minutes down. Counting checks would have said 6 of 16.
    expect(await stats()).toEqual([{ total: 62, up: 52, latency: 5200 }]);
    // Hours without any check are not claimed as uptime.
    await record(600, "healthy");
    expect(await stats()).toEqual([{ total: 77, up: 67, latency: 6700 }]);
  });
});

describe("slowdowns with sparse checks", () => {
  it("asks for fewer recent results and enough checks in the baseline", () => {
    const base = { recent: [900, 950, 900], normalMs: 100, factor: 3, slow: false };
    expect(judgeSlowdown({ ...base, samples: 1440, intervalMinutes: 15 })).toBe(true);
    expect(judgeSlowdown({ ...base, samples: 1440 })).toBeNull();
    expect(judgeSlowdown({ ...base, samples: 1440, intervalMinutes: 60 })).toBeNull();
  });

  it("notices a slowdown, but not from the checks of a single short outage", async () => {
    const { id } = await site("Shop", 15);
    const { check } = (await repository.getPrimaryCheck(id))[0];
    await env.DB.prepare("INSERT INTO check_daily_stats (check_id, day, total, up, latency_total_ms) VALUES (?1, '2026-06-12', 1440, 1440, 144000)").bind(check.id).run();
    const record = (offset: number) => repository.recordHttpCheckResult({
      checkId: check.id, checkedAt: minute(offset).toISOString(), runKey: `s${offset}`, manual: false, state: "healthy", reason: "", message: "", statusCode: 200, latencyMs: 900,
    });
    for (let offset = 0; offset < 12; offset += 1) await record(offset);
    await detectSlowdowns(env.DB, minute(12));
    expect((await repository.getSite(id))?.slowSince).toBeNull();
    await record(20);
    await record(35);
    await detectSlowdowns(env.DB, minute(36));
    expect((await repository.getSite(id))?.slowSince).not.toBeNull();
  });
});

describe("organising over the API", () => {
  async function client() {
    const send = (path: string, method = "GET", body?: unknown, cookie = "") =>
      app.request(`https://beacon.test${path}`, { method, headers: { "content-type": "application/json", cookie }, body: body === undefined ? undefined : JSON.stringify(body) }, env);
    const cookie = (await send("/api/auth/login", "POST", { password })).headers.get("set-cookie")!.split(";")[0];
    return (path: string, method?: string, body?: unknown) => send(path, method, body, cookie);
  }
  const enabled = () => rows("SELECT name, enabled FROM sites ORDER BY name");

  it("pauses and resumes several sites at once and logs only what changed", async () => {
    const send = await client();
    const a = await site("A", 1);
    const b = await site("B", 1);
    await repository.updateSite(b.id, { enabled: false });
    const response = await send("/api/sites/enabled", "PATCH", { ids: [a.id, b.id, a.id], enabled: false });
    expect(await response.json()).toEqual({ changed: [{ id: a.id, name: "A" }] });
    await send("/api/sites/enabled", "PATCH", { ids: [a.id, b.id], enabled: false });
    await send("/api/sites/enabled", "PATCH", { ids: [a.id, b.id], enabled: true });
    expect(await enabled()).toEqual([{ name: "A", enabled: 1 }, { name: "B", enabled: 1 }]);
    expect(await rows("SELECT action, target FROM audit_log WHERE action LIKE '%sites' ORDER BY id")).toEqual([
      { action: "Paused sites", target: "A" }, { action: "Resumed sites", target: "A, B" },
    ]);
  });

  it("changes nothing when one site is missing or the request is malformed", async () => {
    const send = await client();
    const a = await site("A", 1);
    expect((await send("/api/sites/enabled", "PATCH", { ids: [a.id, 99999], enabled: false })).status).toBe(404);
    for (const body of [{ ids: [], enabled: false }, { ids: [a.id] }, { ids: ["x"], enabled: false }]) {
      expect((await send("/api/sites/enabled", "PATCH", body)).status).toBe(400);
    }
    expect(await enabled()).toEqual([{ name: "A", enabled: 1 }]);
    expect(await rows("SELECT id FROM audit_log WHERE action LIKE '%sites'")).toEqual([]);
  });

  it("saves labels and interval, leaves them alone when omitted, and moves them in a backup", async () => {
    const send = await client();
    const input = { name: "Shop", primaryUrl: "https://shop.example/", discoveryEnabled: false };
    const created = await (await send("/api/sites", "POST", { ...input, labels: [" client  A ", "Client a", "live"], checkIntervalMinutes: 15 })).json() as { site: { id: number } };
    await send(`/api/sites/${created.site.id}`, "PUT", input);
    const stored = "SELECT labels_json, check_interval_minutes FROM sites";
    const expected = [{ labels_json: '["client A","live"]', check_interval_minutes: 15 }];
    expect(await rows(stored)).toEqual(expected);
    const backup = await (await send("/api/export", "POST", {})).json() as { sites: Array<Record<string, unknown>> };
    await env.DB.prepare("DELETE FROM sites").run();
    await send("/api/import", "POST", { backup });
    expect(await rows(stored)).toEqual(expected);
    // A file from before this feature.
    await env.DB.prepare("DELETE FROM sites").run();
    delete backup.sites[0].labels;
    delete backup.sites[0].checkIntervalMinutes;
    await send("/api/import", "POST", { backup });
    expect(await rows(stored)).toEqual([{ labels_json: "[]", check_interval_minutes: 1 }]);
  });

  it("refuses unsuitable labels and intervals", () => {
    const base = { name: "Shop", primaryUrl: "https://shop.example/" };
    expect(() => validateSiteInput({ ...base, checkIntervalMinutes: 7 })).toThrow("Check every 1, 5, 15, 30 or 60 minutes");
    expect(() => validateSiteInput({ ...base, labels: ["a,b"] })).toThrow("commas");
    expect(() => validateSiteInput({ ...base, labels: ["x".repeat(25)] })).toThrow("24 characters");
    expect(() => validateSiteInput({ ...base, labels: ["1", "2", "3", "4", "5", "6"] })).toThrow("at most 5");
  });
});

it("keeps existing sites at one minute when upgrading", async () => {
  const index = migrationFiles.indexOf("0011_labels_and_intervals.sql");
  const old = await createDatabase(migrationFiles.slice(0, index));
  try {
    await old.database.prepare("INSERT INTO sites (name, primary_url, created_at, updated_at) VALUES ('S', 'https://s.example/', '', '')").run();
    await applyMigration(old.database, migrationFiles[index]);
    expect(await old.database.prepare("SELECT name, labels_json, check_interval_minutes FROM sites").first()).toEqual({ name: "S", labels_json: "[]", check_interval_minutes: 1 });
  } finally {
    await old.dispose();
  }
});

describe("dashboard filters", () => {
  const make = (name: string, patch: Partial<SiteSummary>) =>
    ({ name, primary_url: `https://${name.toLowerCase()}.example/`, enabled: 1, current_status: "healthy", average_latency_ms: 100, labels_json: "[]", ...patch }) as SiteSummary;
  const sites = [
    make("Alpha", { labels_json: '["Client A"]', average_latency_ms: 50 }),
    make("Beta", { current_status: "down", average_latency_ms: null, labels_json: '["client a","live"]' }),
    make("Gamma", { slow_since: "x", average_latency_ms: 900 }),
    make("Delta", { enabled: 0, current_status: "down", average_latency_ms: 5000 }),
    make("Epsilon", { maintenance_until: "x", current_status: "down" }),
  ];
  const names = (query: string) => filterSites(sites, readFilter(new URLSearchParams(query))).map((site) => site.name);

  it("searches, filters and sorts", () => {
    expect(names("")).toEqual(["Beta", "Gamma", "Epsilon", "Alpha", "Delta"]);
    expect(names("q=GAMMA.example")).toEqual(["Gamma"]);
    expect(names("label=CLIENT+A&sort=name")).toEqual(["Alpha", "Beta"]);
    expect(names("status=problems")).toEqual(["Beta", "Gamma"]);
    expect(names("status=healthy")).toEqual(["Alpha"]);
    expect(names("status=paused")).toEqual(["Delta"]);
    expect(names("status=maintenance")).toEqual(["Epsilon"]);
    expect(names("sort=slowest")).toEqual(["Gamma", "Epsilon", "Alpha", "Beta", "Delta"]);
  });

  it("keeps defaults out of the address and survives nonsense in it", () => {
    expect(writeFilter(readFilter(new URLSearchParams("status=toString&sort=x"))).toString()).toBe("");
    expect(writeFilter(readFilter(new URLSearchParams("q=a+b&label=live&status=paused&sort=name"))).toString()).toBe("q=a+b&label=live&status=paused&sort=name");
  });
});

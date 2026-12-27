import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { app } from "../src/worker";
import { InsightStore } from "../src/worker/db/insight-store";
import { D1Repository } from "../src/worker/db/repository";
import { hashApiKey } from "../src/worker/domain/access";
import { createPasswordHash } from "../src/worker/domain/auth";
import type { MaintenanceWindow } from "../src/worker/domain/maintenance";
import { judgeUptime, presetPeriod, reportCsv, type UptimeReport } from "../src/worker/domain/report";
import { historyStart, historyStartFor, retentionCutoff } from "../src/worker/domain/retention";
import { exportBackup, importBackup, importSchema } from "../src/worker/services/backup";
import { buildReport, plannedSpans } from "../src/worker/services/report";
import type { Env } from "../src/worker/types";
import { formatDuration } from "../src/client/lib/format";
import { applyMigration, createDatabase, migrationFiles } from "./support/database";

let database: D1Database;
let repository: D1Repository;
let env: Env;
let dispose: () => Promise<void>;
const DAY = 24 * 60 * 60_000;

beforeAll(async () => {
  ({ database, dispose } = await createDatabase());
  repository = new D1Repository(database);
  env = {
    DB: database,
    ADMIN_PASSWORD_HASH: await createPasswordHash("correct horse battery staple", new Uint8Array(16).fill(9)),
    SESSION_SECRET: "a-secret-long-enough-for-test-signatures",
    ENCRYPTION_KEY: "0123456789abcdef0123456789abcdef",
  } as Env;
});
afterAll(() => dispose());
beforeEach(async () => {
  await database.batch(["notifications", "sites", "system_state", "maintenance_windows", "api_keys", "audit_log"].map((table) => database.prepare(`DELETE FROM ${table}`)));
});

const count = async (table: string) => (await database.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first<number>("n"))!;
async function site(name = "Shop", target?: number) {
  const row = await repository.createSite({ name, primaryUrl: `https://${name.toLowerCase().replaceAll(/[^a-z]/g, "")}.example/`, uptimeTarget: target });
  const [{ check }] = await repository.getPrimaryCheck(row.id);
  return { id: row.id, checkId: check.id };
}
const stats = (checkId: number, day: string, total: number, up: number, latency = up * 100) =>
  database.prepare("INSERT INTO check_daily_stats (check_id, day, total, up, latency_total_ms) VALUES (?1, ?2, ?3, ?4, ?5)").bind(checkId, day, total, up, latency).run();
const incident = (siteId: number, openedAt: string, closedAt: string | null, cause = "HTTP 503") =>
  database
    .prepare("INSERT INTO site_incidents (site_id, opened_at, latest_failure_at, closed_at, cause, opening_message) VALUES (?1, ?2, ?2, ?3, ?4, '') RETURNING id")
    .bind(siteId, openedAt, closedAt, cause)
    .first<number>("id") as Promise<number>;

describe("periods", () => {
  it("uses whole UTC days and months", () => {
    const now = new Date("2026-03-01T00:30:00.000Z");
    expect(presetPeriod("this-month", now)).toEqual({ from: "2026-03-01", to: "2026-03-01" });
    expect(presetPeriod("last-month", now)).toEqual({ from: "2026-02-01", to: "2026-02-28" });
    expect(presetPeriod("last-month", new Date("2026-01-15T00:00:00Z"))).toEqual({ from: "2025-12-01", to: "2025-12-31" });
    expect(presetPeriod("30-days", now)).toEqual({ from: "2026-01-31", to: "2026-03-01" });
    expect(presetPeriod("90-days", now)).toEqual({ from: "2025-12-02", to: "2026-03-01" });
  });

  it("always reaches back 13 calendar months", () => {
    for (let day = 0; day < 1500; day += 1) {
      const now = new Date(Date.UTC(2026, 0, 1) + day * DAY);
      expect(historyStart(now) <= new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 13, now.getUTCDate())).toISOString().slice(0, 10)).toBe(true);
    }
    const now = new Date("2026-06-12T12:00:00Z");
    expect(historyStartFor(retentionCutoff(now).toISOString())).toBe(historyStart(now));
  });
});

describe("uptime against a target", () => {
  it("allows exactly as many failures as the target says", () => {
    expect(judgeUptime({ total: 1000, up: 999, target: 99.9, measuredMinutes: 1000 })).toEqual({ uptime: 99.9, targetMet: true, budgetMinutes: 1, budgetLeftMinutes: 0 });
    expect(judgeUptime({ total: 1000, up: 998, target: 99.9, measuredMinutes: 1000 })).toEqual({ uptime: 99.8, targetMet: false, budgetMinutes: 1, budgetLeftMinutes: -1 });
    expect(judgeUptime({ total: 43_200, up: 43_200, target: 99.9, measuredMinutes: 43_200 })).toMatchObject({ budgetMinutes: 43.2, budgetLeftMinutes: 43.2 });
    expect(judgeUptime({ total: 0, up: 0, target: 99.9, measuredMinutes: 0 })).toEqual({ uptime: null, targetMet: null, budgetMinutes: null, budgetLeftMinutes: null });
  });

  it("never rounds up, and never contradicts itself", () => {
    expect(judgeUptime({ total: 10_000_000, up: 9_999_999, target: 100, measuredMinutes: 43_200 })).toMatchObject({ uptime: 99.999, targetMet: false, budgetLeftMinutes: -0.1 });
    for (const target of [99, 99.5, 99.9, 99.95, 99.99, 99.999, 100]) {
      for (let failed = 0; failed < 60; failed += 1) {
        const result = judgeUptime({ total: 43_200, up: 43_200 - failed, target, measuredMinutes: 43_200 });
        expect(result.budgetLeftMinutes! >= 0).toBe(result.targetMet);
      }
    }
  });

  it("writes durations people can add up", () => {
    expect([0, 40, 60, 3599, 3600, 200_000].map(formatDuration)).toEqual(["0 min", "under 1 min", "1 min", "1 h", "1 h", "55 h 33 min"]);
  });
});

describe("report figures", () => {
  const now = new Date("2026-06-15T00:00:00.000Z");
  const period = { from: "2026-06-01", to: "2026-06-10" };

  it("adds up checks, incidents and gaps inside the period only", async () => {
    const shop = await site();
    const api = await repository.createHttpCheck({ siteId: shop.id, kind: "manual", name: "API", url: "https://shop.example/api", createdAt: "", updatedAt: "" });
    for (let day = 1; day <= 10; day += 1) await stats(shop.checkId, `2026-06-${String(day).padStart(2, "0")}`, 1440, 1440);
    await stats(api.id, "2026-06-10", 1440, 1420, 1420 * 300);
    await stats(shop.checkId, "2026-05-31", 1440, 0);
    await stats(shop.checkId, "2026-06-11", 1440, 0);
    await incident(shop.id, "2026-05-31T23:00:00.000Z", "2026-06-01T00:30:00.000Z");
    await incident(shop.id, "2026-06-10T10:00:00.000Z", "2026-06-10T10:20:00.000Z");
    await incident(shop.id, "2026-05-30T10:00:00.000Z", "2026-05-31T10:00:00.000Z");
    await incident(shop.id, "2026-06-11T00:00:00.000Z", null);
    const blog = await site("Blog", 99);
    await stats(blog.checkId, "2026-06-09", 700, 690);
    await site("New");

    const report = await buildReport(database, period, now);
    expect(report).toMatchObject({ days: 10, unfinished: false });
    expect(report.sites.map((entry) => entry.name)).toEqual(["Blog", "New", "Shop"]);
    expect(report.sites[2]).toMatchObject({
      target: 99.9, uptime: 99.873, targetMet: false, averageMs: Math.round((14_400 * 100 + 1420 * 300) / 15_820),
      incidents: 2, downSeconds: 50 * 60, maintenanceSeconds: 0, measuredMinutes: 14_400, daysMeasured: 10, coverage: 100, partial: false, budgetMinutes: 14.4,
    });
    expect(report.sites[0]).toMatchObject({ target: 99, uptime: 98.571, daysMeasured: 1, coverage: 4.8, partial: true, budgetMinutes: 7, budgetLeftMinutes: -3 });
    expect(report.sites[1]).toMatchObject({ uptime: null, targetMet: null, averageMs: null, budgetLeftMinutes: null, coverage: 0, partial: true, incidents: 0 });
    expect(report.incidents.map((entry) => [entry.openedAt, entry.downSeconds])).toEqual([["2026-06-10T10:00:00.000Z", 1200], ["2026-05-31T23:00:00.000Z", 1800]]);
  });

  it("judges an unfinished day only by the time that has passed", async () => {
    const shop = await site();
    await stats(shop.checkId, "2026-06-15", 358, 358);
    await incident(shop.id, "2026-06-15T05:00:00.000Z", null);
    const at = new Date("2026-06-15T06:00:00.000Z");
    const report = await buildReport(database, { from: "2026-06-15", to: "2026-06-15" }, at);
    expect(report.unfinished).toBe(true);
    expect(report.sites[0]).toMatchObject({ partial: false, coverage: 99.4, downSeconds: 3600 });
  });

  it("reads daily statistics as minutes, however often a site is checked", async () => {
    // An hourly site: 23 successes worth 60 minutes each, one failure worth a single minute.
    const shop = await site();
    await stats(shop.checkId, "2026-06-10", 23 * 60 + 1, 23 * 60, 23 * 60 * 250);
    const [figures] = (await buildReport(database, { from: "2026-06-10", to: "2026-06-10" }, now)).sites;
    expect(figures).toMatchObject({ measuredMinutes: 1381, averageMs: 250, uptime: 99.927, partial: false, budgetMinutes: 1.3, budgetLeftMinutes: 0.3 });
    await database.prepare("UPDATE check_daily_stats SET total = 1300, up = 1300").run();
    expect((await buildReport(database, { from: "2026-06-10", to: "2026-06-10" }, now)).sites[0].partial).toBe(true);
  });

  it("matches the 30-day uptime of the dashboard", async () => {
    const shop = await site();
    const today = new Date();
    for (let age = 0; age < 40; age += 1) await stats(shop.checkId, new Date(today.getTime() - age * DAY).toISOString().slice(0, 10), 1000, 1000 - age);
    const [listed] = (await repository.listSites()) as unknown as Array<{ uptime30d: number }>;
    const report = await buildReport(database, presetPeriod("30-days", today), today);
    expect(report.sites[0].uptime).toBe(Math.floor(listed.uptime30d * 1000) / 1000);
  });

  it("shows how much of an outage fell into planned maintenance, counting overlapping windows once", async () => {
    const shop = await site();
    const window = (patch: Partial<MaintenanceWindow>) =>
      database
        .prepare("INSERT INTO maintenance_windows (name, all_sites, site_ids_json, start_local, time_zone, duration_minutes, repeat, enabled, created_at, updated_at) VALUES ('w', ?1, ?2, ?3, ?4, ?5, ?6, ?7, '', '')")
        .bind(patch.allSites ? 1 : 0, JSON.stringify(patch.siteIds ?? []), patch.startLocal!, patch.timeZone ?? "UTC", patch.durationMinutes!, patch.repeat ?? "none", patch.enabled === false ? 0 : 1)
        .run();
    await window({ allSites: true, startLocal: "2026-06-01T04:00", timeZone: "Europe/Berlin", durationMinutes: 60, repeat: "daily" }); // 02:00 to 03:00 UTC
    await window({ siteIds: [shop.id], startLocal: "2026-06-04T02:30", durationMinutes: 60 });
    await window({ siteIds: [shop.id + 1000], startLocal: "2026-06-04T00:00", durationMinutes: 600 });
    await window({ allSites: true, startLocal: "2026-06-04T00:00", durationMinutes: 600, enabled: false });
    await incident(shop.id, "2026-06-04T01:00:00.000Z", "2026-06-05T02:15:00.000Z");
    const [figures] = (await buildReport(database, period, now)).sites;
    expect(figures).toMatchObject({ downSeconds: 25.25 * 3600, maintenanceSeconds: (90 + 15) * 60 });
  });

  it("walks through a year of daily maintenance quickly", () => {
    const window = { id: 1, name: "Nightly", allSites: true, siteIds: [], startLocal: "2025-01-01T01:00", timeZone: "America/New_York", durationMinutes: 30, repeat: "daily" as const, announce: false, enabled: true };
    const spans = plannedSpans([window], Date.parse("2025-06-01"), Date.parse("2026-06-01"));
    expect(spans).toHaveLength(365);
    expect(plannedSpans([{ ...window, startLocal: "2030-01-01T01:00" }], Date.parse("2025-06-01"), Date.parse("2026-06-01"))).toEqual([]);
  });
});

describe("CSV", () => {
  const report = (name: string): UptimeReport => ({
    from: "2026-06-01", to: "2026-06-30", generatedAt: "", days: 30, unfinished: false, incidents: [],
    sites: [{
      id: 1, name, enabled: true, target: 99.9, uptime: 99.8, targetMet: false, averageMs: 120, incidents: 1, downSeconds: 90, maintenanceSeconds: 0,
      budgetMinutes: 43.2, budgetLeftMinutes: -43.2, measuredMinutes: 43_200, daysMeasured: 30, coverage: 100, partial: false,
    }],
  });
  const firstCell = (name: string) => reportCsv(report(name)).split("\r\n")[1].split(",2026")[0];

  it("does not let a site name become a formula", () => {
    for (const name of ["=HYPERLINK(1)", "+1", "-1+1", "@SUM(A1)", "\t=1", " =1", "\r=1", "\uFF1D1"]) expect(firstCell(name)).toBe(`"'${name}"`);
    expect(firstCell('Shop, "EU"')).toBe('"Shop, ""EU"""');
    expect(firstCell("Shop - EU")).toBe('"Shop - EU"');
  });
  it("keeps numbers as numbers", () => {
    expect(reportCsv(report("Shop")).split("\r\n")[1]).toBe('"Shop",2026-06-01,2026-06-30,99.800,99.9,no,120,1,1.5,0.0,43.2,-43.2,100.0,30,30');
    expect(reportCsv(report("Shop")).startsWith("\uFEFF")).toBe(true);
  });
});

describe("keeping 13 months of history", () => {
  const daysAgo = (days: number) => new Date(Date.now() - days * DAY).toISOString();

  it("changes nothing in the views that cover 30 days or less", async () => {
    const shop = await site();
    await database.prepare("UPDATE sites SET status_visible = 1").run();
    const journey = await repository.createJourney({ siteId: shop.id, name: "Checkout", createdAt: "", updatedAt: "" });
    const record = async (age: number, total: number, up: number, latency: number) => {
      await stats(shop.checkId, daysAgo(age).slice(0, 10), total, up, latency);
      const id = await incident(shop.id, daysAgo(age + 0.05), daysAgo(age), `cause ${age}`);
      await database.batch([
        database.prepare("INSERT INTO incident_events (incident_id, check_id, kind, occurred_at, message) VALUES (?1, ?2, 'opened', ?3, 'm')").bind(id, shop.checkId, daysAgo(age)),
        database.prepare("INSERT INTO incident_checks (incident_id, check_id, first_failed_at, last_failed_at, recovered_at) VALUES (?1, ?2, ?3, ?3, ?3)").bind(id, shop.checkId, daysAgo(age)),
        database.prepare("INSERT INTO incident_journeys (incident_id, journey_id, first_failed_at, last_failed_at, recovered_at) VALUES (?1, ?2, ?3, ?3, ?3)").bind(id, journey.id, daysAgo(age)),
        database.prepare("INSERT INTO incident_notes (incident_id, author, body, public, created_at) VALUES (?1, 'Ada', 'note', 1, ?2)").bind(id, daysAgo(age)),
      ]);
      return id;
    };
    const today = new Date();
    const from = `${daysAgo(7).slice(0, 10)}T00:00:00.000Z`;
    const to = `${daysAgo(0).slice(0, 10)}T00:00:00.000Z`;
    const insights = new InsightStore(database);
    const views = async () => ({
      dashboard: await repository.listSites(),
      detail: await repository.getSiteDetail(shop.id),
      status: await insights.published(today, []),
      weekly: await insights.weekly(from, to),
      slowdown: await insights.slowCandidates(today),
      reminders: await insights.dueReminders(today.toISOString()),
      open: await repository.listOpenIncidentSiteIds(),
      backup: { ...(await exportBackup(env)), exportedAt: null },
    });

    const recent = [];
    for (const age of [0.5, 3, 12, 29]) recent.push(await record(age, 1440, 1430, 143_000));
    const before = await views();
    expect(before.detail!.incidents).toHaveLength(4);
    expect(before.dashboard[0]).toMatchObject({ uptime30d: (100 * 1430) / 1440 });

    // What used to be deleted: a year of terrible, slow days.
    const old = [];
    for (let age = 30.5; age < 395; age += 40) old.push(await record(age, 1440, 10, 9_000_000));
    expect(await views()).toEqual(before);

    const ancient = [await record(400, 1440, 10, 1), await record(420, 1440, 10, 1)];
    await repository.deleteExpiredSiteData(retentionCutoff(today).toISOString());
    expect(await views()).toEqual(before);
    expect(await count("check_daily_stats")).toBe(recent.length + old.length);
    expect(await count("site_incidents")).toBe(recent.length + old.length);
    // Timelines, affected checks and notes go with the raw results, as before.
    for (const table of ["incident_events", "incident_checks", "incident_journeys", "incident_notes"]) expect(await count(table)).toBe(recent.length);
    expect(await insights.getIncident(recent[0])).not.toBeNull();
    expect(await insights.getIncident(old[0])).toBeNull();
    expect(await insights.getIncident(ancient[0])).toBeNull();
    expect((await buildReport(database, { from: historyStart(today), to: today.toISOString().slice(0, 10) }, today)).sites[0].incidents).toBe(recent.length + old.length);
  }, 30_000);

  it("keeps the timeline of an outage that is still open", async () => {
    const shop = await site();
    const id = await incident(shop.id, daysAgo(60), null);
    await database.prepare("INSERT INTO incident_events (incident_id, kind, occurred_at, message) VALUES (?1, 'opened', ?2, '')").bind(id, daysAgo(60)).run();
    await repository.deleteExpiredSiteData(retentionCutoff().toISOString());
    expect((await repository.getSiteDetail(shop.id))!.incidents[0].events).toHaveLength(1);
  });

  it("deletes in batches and reads only what it needs", async () => {
    const shop = await site();
    await database
      .prepare(
        `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 1200)
         INSERT INTO check_daily_stats (check_id, day, total, up) SELECT ?1, date('2020-01-01', '+' || i || ' days'), 1, 1 FROM n`,
      )
      .bind(shop.checkId)
      .run();
    // Twenty batches of 50 stop short of 1,200, so one hourly run stays bounded and the next one continues.
    const cutoff = retentionCutoff().toISOString();
    await repository.deleteExpiredSiteData(cutoff, 50);
    expect(await count("check_daily_stats")).toBe(200);
    await repository.deleteExpiredSiteData(cutoff, 50);
    expect(await count("check_daily_stats")).toBe(0);
  });

  it("never scans the longer tables", async () => {
    const statements: string[] = [];
    const recording = new Proxy(database, {
      get: (target, key) => {
        if (key === "prepare") return (sql: string) => (statements.push(sql), target.prepare(sql));
        const value = Reflect.get(target, key) as unknown;
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const shop = await site();
    const watched = new D1Repository(recording);
    const now = new Date();
    await watched.deleteExpiredSiteData(retentionCutoff(now).toISOString());
    await watched.listSites();
    await watched.getSiteDetail(shop.id);
    await watched.listOpenIncidentSiteIds();
    await new InsightStore(recording).published(now, []);
    await new InsightStore(recording).slowCandidates(now);
    await buildReport(recording, presetPeriod("last-month", now), now);
    const relevant = statements.filter((sql) => /check_daily_stats|site_incidents/.test(sql));
    expect(relevant.length).toBeGreaterThan(10);
    for (const sql of relevant) {
      const parameters = Math.max(0, ...[...sql.matchAll(/\?(\d*)/g)].map((match, index) => Number(match[1] || index + 1)));
      const plan = await database.prepare(`EXPLAIN QUERY PLAN ${sql}`).bind(...Array.from({ length: parameters }, () => 1)).all<{ detail: string }>();
      const scans = plan.results.map((row) => row.detail).filter((detail) => /^SCAN (?:d|i|check_daily_stats|site_incidents)\b/.test(detail));
      expect(scans, sql).toEqual([]);
    }
  });

  it("adds the target and the index to a populated database", async () => {
    const position = migrationFiles.indexOf("0008_uptime_reports.sql");
    const old = await createDatabase(migrationFiles.slice(0, position));
    try {
      await old.database.prepare("INSERT INTO sites (id, name, primary_url, created_at, updated_at) VALUES (1, 'S', 'https://s.example/', '', '')").run();
      await old.database.prepare("INSERT INTO site_incidents (site_id, opened_at, latest_failure_at, cause, opening_message) VALUES (1, 'a', 'a', 'c', 'm')").run();
      await applyMigration(old.database, migrationFiles[position]);
      expect(await old.database.prepare("SELECT name, uptime_target FROM sites").first()).toEqual({ name: "S", uptime_target: 99.9 });
      expect(await old.database.prepare("SELECT COUNT(*) AS n FROM site_incidents").first("n")).toBe(1);
    } finally {
      await old.dispose();
    }
  });
});

describe("reports API", () => {
  const key = `bcn_${"a".repeat(48)}`;
  const request = (path: string, init: { method?: string; body?: unknown } = {}) =>
    app.request(`https://beacon.test${path}`, {
      method: init.method, headers: { authorization: `Bearer ${key}`, "content-type": "application/json" }, body: init.body ? JSON.stringify(init.body) : undefined,
    }, env);
  const as = async (role: "admin" | "viewer") => {
    await database.prepare("DELETE FROM api_keys").run();
    await database.prepare("INSERT INTO api_keys (name, role, prefix, key_hash, created_by, created_at) VALUES ('k', ?1, 'bcn_', ?2, 'Owner', '')").bind(role, await hashApiKey(key)).run();
  };

  it("needs a session, and lets viewers read but not change the target", async () => {
    const shop = await site();
    expect((await app.request("https://beacon.test/api/reports?from=2026-01-01&to=2026-01-02", {}, env)).status).toBe(401);
    await as("viewer");
    const period = presetPeriod("30-days", new Date());
    const response = await request(`/api/reports?from=${period.from}&to=${period.to}`);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ ...period, days: 30, sites: [{ name: "Shop", target: 99.9 }] });
    expect((await request(`/api/sites/${shop.id}`, { method: "PUT", body: { name: "Shop", primaryUrl: "https://shop.example/", uptimeTarget: 50 } })).status).toBe(403);
  });

  it("explains periods it cannot report on", async () => {
    await as("admin");
    const day = (offset: number) => new Date(Date.now() + offset * DAY).toISOString().slice(0, 10);
    const problem = async (query: string) => {
      const response = await request(`/api/reports${query}`);
      expect(response.status).toBe(400);
      return ((await response.json()) as { error: string }).error;
    };
    expect(await problem("")).toBe("Choose a first and a last day");
    expect(await problem("?from=2026-02-30&to=2026-03-01")).toBe("This day does not exist");
    expect(await problem("?from=1&to=2")).toBe("Write days as YYYY-MM-DD");
    expect(await problem(`?from=${day(-1)}&to=${day(-2)}`)).toContain("must not be after");
    expect(await problem(`?from=${day(-1)}&to=${day(2)}`)).toContain("future");
    expect(await problem(`?from=${day(-398)}&to=${day(-1)}`)).toContain("13 months");
    expect((await request(`/api/reports?from=${historyStart()}&to=${day(0)}`)).status).toBe(200);
  });

  it("saves the target, keeps it when left out, and refuses nonsense", async () => {
    await as("admin");
    const shop = await site();
    const put = (body: object) => request(`/api/sites/${shop.id}`, { method: "PUT", body: { name: "Shop", primaryUrl: "https://shop.example/", ...body } });
    expect((await put({ uptimeTarget: 99.95 })).status).toBe(200);
    expect(await (await put({})).json()).toMatchObject({ uptimeTarget: 99.95 });
    for (const uptimeTarget of [0, 49.9, 100.1, 99.99999, "99", null]) expect((await put({ uptimeTarget })).status).toBe(400);
  });

  it("moves the target with a backup and accepts older files", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    await site("Shop", 99.5);
    const backup = await exportBackup(env);
    expect(backup.sites[0]).toMatchObject({ uptimeTarget: 99.5 });
    const restore = async (file: unknown) => {
      await database.prepare("DELETE FROM sites").run();
      await importBackup(env, importSchema.parse({ backup: file }));
      return database.prepare("SELECT uptime_target FROM sites").first("uptime_target");
    };
    expect(await restore(backup)).toBe(99.5);
    const older = structuredClone(backup) as unknown as { sites: Array<Record<string, unknown>> };
    delete older.sites[0].uptimeTarget;
    expect(await restore(older)).toBe(99.9);
  });
});

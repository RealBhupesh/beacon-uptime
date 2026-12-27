import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { D1Repository } from "../src/worker/db/repository";
import { encryptSecretJson, importEncryptionKey } from "../src/worker/domain/crypto";
import { evaluateHeartbeat } from "../src/worker/domain/heartbeats";
import { runScheduled } from "../src/worker/scheduled";
import { executeDueChecks } from "../src/worker/services/check-executor";
import type { Env } from "../src/worker/types";
import { applyMigration, createDatabase, migrationFiles } from "./support/database";

let database: D1Database;
let repository: D1Repository;
let dispose: () => Promise<void>;
const start = Date.parse("2026-06-13T10:05:00.000Z");
const minute = (offset: number) => new Date(start + offset * 60_000);

beforeAll(async () => {
  ({ database, dispose } = await createDatabase());
  repository = new D1Repository(database);
});
afterAll(() => dispose());
beforeEach(async () => {
  for (const table of ["notifications", "operational_warnings", "sites", "leases", "system_state", "alert_channels", "heartbeats"]) {
    await database.prepare(`DELETE FROM ${table}`).run();
  }
});

const rows = async <T>(sql: string) => (await database.prepare(sql).all<T>()).results;
const site = (name = "Shop") => repository.createSite({ name, primaryUrl: `https://${name.toLowerCase()}.example/` });
const run = async (offset: number, fetcher: (url: string) => Response | Promise<Response>, encryptionKey?: string) =>
  executeDueChecks(repository, await repository.listDueHttpChecks(), minute(offset), {
    encryptionKey,
    fetch: async (input) => fetcher(String(input)),
    confirmationDelayMs: 0,
  });
const up = () => new Response("ok");
const down = () => new Response("no", { status: 503 });

describe("scheduled monitoring against D1", () => {
  it("opens one incident for an outage and closes it on recovery", async () => {
    await site();
    await run(0, up);
    expect(await rows("SELECT current_status FROM sites")).toEqual([{ current_status: "healthy" }]);
    await run(1, down);
    await run(2, down);
    expect(await rows("SELECT current_status FROM sites")).toEqual([{ current_status: "down" }]);
    // Repeated failures are not repeated in the timeline.
    expect(await rows("SELECT kind FROM incident_events ORDER BY id")).toEqual([{ kind: "opened" }, { kind: "joined" }]);
    await run(3, up);
    expect(await rows("SELECT kind FROM notifications ORDER BY id")).toEqual([{ kind: "down" }, { kind: "recovery" }]);
    expect(await rows("SELECT total, up FROM check_daily_stats")).toEqual([{ total: 4, up: 2 }]);
    expect(await rows("SELECT current_status FROM sites")).toEqual([{ current_status: "healthy" }]);
  });

  it("does not alert when the confirmation request succeeds", async () => {
    await site();
    let calls = 0;
    await run(0, () => (calls++ === 0 ? down() : up()));
    expect(calls).toBe(2);
    expect(await rows("SELECT id FROM site_incidents")).toEqual([]);
  });

  it("closes an incident whose only failing check was paused", async () => {
    const { id } = await site();
    const check = await repository.createHttpCheck({
      siteId: id, kind: "manual", name: "API", url: "https://shop.example/api",
      assertionsJson: '[{"type":"status","min":200,"max":299,"critical":true}]', createdAt: "", updatedAt: "",
    });
    const fetcher = (url: string) => (url.endsWith("/api") ? down() : up());
    await run(0, fetcher);
    expect(await repository.getOpenSiteIncident(id)).not.toBeNull();
    await repository.updateHttpCheck(check.id, { enabled: false });
    await run(1, fetcher);
    await run(2, fetcher);
    expect(await repository.getOpenSiteIncident(id)).toBeNull();
    expect((await repository.getSite(id))?.currentStatus).toBe("healthy");
  });

  it("closes an incident whose only failing check was deleted, and does not rediscover it", async () => {
    const { id } = await site();
    const url = "https://shop.example/api";
    await repository.upsertDiscoveryCandidate({
      siteId: id, normalizedUrl: url, method: "GET", source: "html", confidence: 50, decision: "active", firstSeenAt: "x", lastSeenAt: "x",
    });
    const check = await repository.createHttpCheck({
      siteId: id, kind: "discovered", name: "API", url,
      assertionsJson: '[{"type":"status","min":200,"max":299,"critical":true}]', createdAt: "", updatedAt: "",
    });
    await run(0, (target) => (target === url ? down() : up()));
    await repository.deleteHttpCheck(check.id);
    await run(2, up);
    expect(await repository.getOpenSiteIncident(id)).toBeNull();
    expect((await repository.listDiscoveryCandidates(id))[0].decision).toBe("suppressed");
  });

  it("keeps a site degraded even when a healthy check reports last", async () => {
    const { id } = await site();
    await database
      .prepare("UPDATE http_checks SET assertions_json = ?1")
      .bind('[{"type":"text","value":"absent","critical":false}]')
      .run();
    await repository.createHttpCheck({
      siteId: id, kind: "manual", name: "API", url: "https://shop.example/api",
      assertionsJson: '[{"type":"status","min":200,"max":299,"critical":true}]', createdAt: "", updatedAt: "",
    });
    await run(0, up);
    expect((await repository.getSite(id))?.currentStatus).toBe("degraded");
  });

  it("keeps monitoring everything else when one check has undecryptable credentials", async () => {
    const { id } = await site();
    const check = await repository.createHttpCheck({
      siteId: id, kind: "manual", name: "Private", url: "https://shop.example/private", createdAt: "", updatedAt: "",
    });
    const envelope = await encryptSecretJson({ auth: { type: "none" }, secretHeaders: [] }, await importEncryptionKey("k".repeat(32)));
    await repository.saveHttpCheckSecret(check.id, JSON.stringify(envelope));
    await run(0, up, "a different key that is long enough!");
    await run(1, up, "a different key that is long enough!");
    expect(await rows("SELECT check_id FROM http_check_results WHERE check_id <> " + check.id)).toHaveLength(2);
    expect(await rows("SELECT kind FROM operational_warnings")).toEqual([{ kind: "check_credentials" }]);
  });

  it("ignores duplicate deliveries of the same minute", async () => {
    await site();
    await run(0, up);
    await run(0, up);
    expect(await rows("SELECT total FROM check_daily_stats")).toEqual([{ total: 1 }]);
  });

  it("skips checks paused while their queue message was in flight", async () => {
    const { id } = await site();
    const [{ check }] = await repository.listDueHttpChecks();
    await repository.updateSite(id, { enabled: false });
    expect(await repository.getHttpChecksByIds([check.id])).toEqual([]);
  });

  it("opens a single incident when two workers report the same outage", async () => {
    const { id } = await site();
    const input = { siteId: id, openedAt: "a", latestFailureAt: "a", cause: "x", openingMessage: "x" };
    const opened = await Promise.all([repository.openSiteIncident(input), repository.openSiteIncident(input)]);
    expect(opened.map((entry) => entry.created).sort()).toEqual([false, true]);
    expect(opened[0].id).toBe(opened[1].id);
  });

  it("removes expired history in full, not one page per hour", async () => {
    await site();
    const [{ check }] = await repository.listDueHttpChecks();
    await database
      .prepare(
        `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 1200)
         INSERT INTO http_check_results (check_id, checked_at, run_key, state, reason, message, latency_ms)
         SELECT ?1, '2026-01-01T00:00:00.000Z', 'old:' || i, 'healthy', 'healthy', '', 1 FROM n`,
      )
      .bind(check.id)
      .run();
    await run(0, up);
    await repository.deleteExpiredSiteData("2026-05-14T00:00:00.000Z", 500);
    expect(await rows("SELECT COUNT(*) AS n FROM http_check_results")).toEqual([{ n: 1 }]);
    const plan = await database
      .prepare("EXPLAIN QUERY PLAN SELECT r.id FROM http_checks c CROSS JOIN http_check_results r ON r.check_id = c.id AND r.checked_at < '2026'")
      .all<{ detail: string }>();
    expect(plan.results.map((row) => row.detail).join()).toContain("http_check_results_check_time_idx");
  });
});

describe("full cron run", () => {
  it("emails an alert in the same minute as the failure", async () => {
    await repository.createSite({ name: "Shop", primaryUrl: "http://shop.example/" });
    const emails: Array<{ subject: string; to: string[] }> = [];
    vi.stubGlobal("fetch", vi.fn(async (input: string, init?: RequestInit) => {
      if (String(input).startsWith("https://api.resend.com")) {
        emails.push(JSON.parse(String(init?.body)));
        return Response.json({ id: "1" });
      }
      return down();
    }));
    vi.useFakeTimers({ toFake: ["setTimeout"], shouldAdvanceTime: true, advanceTimeDelta: 500 });
    const env = {
      DB: database, RESEND_API_KEY: "key", ALERT_EMAIL: "a@example.com, b@example.com", ALERT_FROM: "Beacon <x@example.com>",
    } as Env;
    // Deliberately not minute 0: delivery used to wait for the top of the hour.
    await runScheduled(env, Date.parse("2026-06-13T10:17:00.000Z"));
    vi.useRealTimers();
    expect(emails).toEqual([expect.objectContaining({ subject: "DOWN: Shop", to: ["a@example.com", "b@example.com"] })]);
    expect(await repository.getHeartbeat()).toBe("2026-06-13T10:17:00.000Z");
  });

  it("surfaces undelivered alerts instead of marking them sent", async () => {
    await repository.createSite({ name: "Shop", primaryUrl: "http://shop.example/" });
    vi.stubGlobal("fetch", vi.fn(async () => down()));
    vi.useFakeTimers({ toFake: ["setTimeout"], shouldAdvanceTime: true, advanceTimeDelta: 500 });
    await runScheduled({ DB: database } as Env, Date.now());
    vi.useRealTimers();
    expect(await rows("SELECT status FROM notifications")).toEqual([{ status: "failed" }]);
    expect(await repository.listGlobalWarnings()).toEqual([expect.objectContaining({ kind: "alert_delivery" })]);
  });
});

describe("alert channels and heartbeats", () => {
  const encryptionKey = "k".repeat(32);
  const env = () => ({ DB: database, ENCRYPTION_KEY: encryptionKey }) as Env;
  const channel = async (name: string, url: string) => {
    const envelope = await encryptSecretJson({ url, secret: null }, await importEncryptionKey(encryptionKey));
    return repository.createAlertChannel({ kind: "webhook", name, host: new URL(url).host, envelopeJson: JSON.stringify(envelope) });
  };
  const heartbeat = async (pingedAt: string) => {
    const row = await repository.createHeartbeat({ name: "Backup", token: "t", periodSeconds: 60, graceSeconds: 60 });
    await database.prepare("UPDATE heartbeats SET current_status = 'healthy', last_ping_at = ?1, watched_since = ?1").bind(pingedAt).run();
    return row;
  };
  const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();

  it("delivers a missed heartbeat to every channel, even when one of them is broken", async () => {
    const broken = await channel("Broken", "https://broken.example/hook");
    await channel("Working", "https://working.example/hook");
    await heartbeat(ago(10));
    const received: Array<{ kind: string; name: string }> = [];
    vi.stubGlobal("fetch", vi.fn(async (input: string, init: RequestInit) => {
      if (input.includes("broken")) return down();
      received.push(JSON.parse(String(init.body)));
      return up();
    }));
    await runScheduled(env(), Date.now());
    await runScheduled(env(), Date.now() + 60_000);
    expect(received).toEqual([expect.objectContaining({ kind: "down", name: "Backup" })]);
    expect(await rows("SELECT channel_id IS NULL AS email, status FROM notifications ORDER BY id")).toEqual([
      { email: 1, status: "failed" }, { email: 0, status: "retry" }, { email: 0, status: "sent" },
    ]);
    // Email was never set up, which is fine while a channel exists.
    expect(await repository.listGlobalWarnings()).toEqual([]);
    expect((await repository.getAlertChannel(broken.id))?.lastError).toContain("HTTP 503");

    await repository.updateAlertChannel(broken.id, { enabled: false });
    await repository.updateAlertChannel(broken.id, { enabled: true });
    expect(await rows("SELECT id FROM notifications WHERE status IN ('retry', 'pending')")).toEqual([]);
  });

  it("warns when a channel rejects an alert for good", async () => {
    await channel("Gone", "https://gone.example/hook");
    await heartbeat(ago(10));
    vi.stubGlobal("fetch", vi.fn(async () => new Response("no", { status: 410 })));
    await runScheduled(env(), Date.now());
    expect((await repository.listGlobalWarnings()).map((warning) => warning.message)).toEqual([expect.stringContaining("Gone")]);
  });

  it("discards a decision that a ping has overtaken", async () => {
    await heartbeat(ago(10));
    const [stale] = await repository.listEnabledHeartbeats();
    await repository.pingHeartbeat("t", false, new Date().toISOString());
    await repository.transitionHeartbeat(stale, evaluateHeartbeat(stale, new Date())!);
    expect(await rows("SELECT id FROM notifications")).toEqual([]);
    expect(await rows("SELECT id FROM heartbeat_events")).toEqual([]);
    expect(await rows("SELECT current_status FROM heartbeats")).toEqual([{ current_status: "healthy" }]);
  });

  it("limits each destination separately so a backlog cannot starve the others", async () => {
    const { id } = await channel("Slow", "https://slow.example/hook");
    const insert = "INSERT INTO notifications (channel_id, kind, idempotency_key, status, payload_json, created_at) VALUES";
    await database.batch(Array.from({ length: 15 }, (_, index) => database.prepare(`${insert} (${id}, 'down', 'c${index}', 'pending', '{}', '')`)));
    await database.prepare(`${insert} (NULL, 'down', 'mail', 'pending', '{}', '')`).run();
    const due = await repository.listDueNotifications(new Date().toISOString());
    expect(due.filter((entry) => entry.channelId === id)).toHaveLength(10);
    expect(due.filter((entry) => entry.channelId === null)).toHaveLength(1);
  });
});

describe("upgrade migration", () => {
  it("backfills statistics, repairs drifted URLs and collapses repeated warnings", async () => {
    const old = await createDatabase(migrationFiles.slice(0, 3));
    try {
      await old.database.batch(
        [
          "INSERT INTO sites (id, name, primary_url, created_at, updated_at) VALUES (1, 'S', 'https://new.example/', '', '')",
          "INSERT INTO http_checks (id, site_id, kind, name, url, created_at, updated_at) VALUES (1, 1, 'primary', 'S', 'https://old.example/', '', '')",
          "INSERT INTO http_check_results (check_id, checked_at, run_key, state, reason, message, latency_ms) VALUES (1, '2026-06-01T00:00:00Z', 'a', 'healthy', '', '', 10), (1, '2026-06-01T00:01:00Z', 'b', 'down', '', '', 30)",
          "INSERT INTO operational_warnings (site_id, kind, message, occurred_at) VALUES (1, 'tls_refresh', '1', '1'), (1, 'tls_refresh', '2', '2')",
        ].map((sql) => old.database.prepare(sql)),
      );
      await applyMigration(old.database, migrationFiles[3]);
      const first = (sql: string) => old.database.prepare(sql).first();
      expect(await first("SELECT * FROM check_daily_stats")).toEqual({ check_id: 1, day: "2026-06-01", total: 2, up: 1, latency_total_ms: 40 });
      expect(await first("SELECT url FROM http_checks")).toEqual({ url: "https://new.example/" });
      expect(await first("SELECT COUNT(*) AS n FROM operational_warnings WHERE resolved_at IS NULL")).toEqual({ n: 1 });
    } finally {
      await old.dispose();
    }
  });
});

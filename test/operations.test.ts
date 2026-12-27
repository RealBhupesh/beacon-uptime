import { describe, expect, it, vi } from "vitest";
import { responseExcerpt } from "../src/worker/domain/api-checks";
import { describeActivity } from "../src/worker/domain/activity";
import { compareRecords, expiryMessage, expiryThreshold } from "../src/worker/domain/domains";
import { activeUntil, maintenanceSchema, type MaintenanceWindow } from "../src/worker/domain/maintenance";
import { isQuiet, latestStart, nextStart } from "../src/worker/domain/schedule";
import { alertSettingsSchema, parseRules } from "../src/worker/domain/settings";
import { judgeSlowdown } from "../src/worker/domain/slowdown";
import { summaryDue, summaryText } from "../src/worker/domain/summary";
import type { DomainRow } from "../src/worker/db/insight-store";
import { DomainWatcher } from "../src/worker/services/domain-watcher";
import { HttpCheckRunner, type ExecutableHttpCheck } from "../src/worker/services/http-check-runner";

const at = (value: string) => new Date(value);

describe("schedules", () => {
  const window = (patch: Partial<MaintenanceWindow>): MaintenanceWindow => ({
    id: 1, name: "Deploy", allSites: true, siteIds: [], startLocal: "2026-03-01T02:30", timeZone: "Europe/Berlin",
    durationMinutes: 60, repeat: "none", announce: true, enabled: true, ...patch,
  });

  it("covers exactly the planned time in the chosen zone", () => {
    expect(activeUntil(window({}), at("2026-03-01T01:29:59Z"))).toBeNull();
    expect(activeUntil(window({}), at("2026-03-01T01:30:00Z"))?.toISOString()).toBe("2026-03-01T02:30:00.000Z");
    expect(activeUntil(window({}), at("2026-03-01T02:30:00Z"))).toBeNull();
    expect(activeUntil(window({ enabled: false }), at("2026-03-01T01:40:00Z"))).toBeNull();
  });

  it("keeps the local time across daylight saving changes", () => {
    const daily = window({ repeat: "daily", startLocal: "2026-03-01T09:00" });
    expect(latestStart(daily, at("2026-03-28T12:00:00Z"))?.toISOString()).toBe("2026-03-28T08:00:00.000Z");
    expect(latestStart(daily, at("2026-03-30T12:00:00Z"))?.toISOString()).toBe("2026-03-30T07:00:00.000Z");
    expect(nextStart(daily, at("2026-03-28T12:00:00Z"))?.toISOString()).toBe("2026-03-29T07:00:00.000Z");
  });

  it("handles windows that run past midnight and repeat weekly", () => {
    const weekly = window({ repeat: "weekly", startLocal: "2026-06-06T23:00", timeZone: "UTC", durationMinutes: 180 });
    expect(activeUntil(weekly, at("2026-06-14T01:30:00Z"))?.toISOString()).toBe("2026-06-14T02:00:00.000Z");
    expect(activeUntil(weekly, at("2026-06-15T01:30:00Z"))).toBeNull();
    expect(nextStart(weekly, at("2026-06-14T01:30:00Z"))?.toISOString()).toBe("2026-06-20T23:00:00.000Z");
    expect(latestStart(weekly, at("2026-06-01T00:00:00Z"))).toBeNull();
    expect(nextStart(window({}), at("2026-03-02T00:00:00Z"))).toBeNull();
  });

  it("rejects windows that would never end or cover nothing", () => {
    const base = { name: "X", allSites: true, startLocal: "2026-06-06T23:00", timeZone: "UTC", durationMinutes: 60 };
    expect(maintenanceSchema.safeParse(base).success).toBe(true);
    expect(maintenanceSchema.safeParse({ ...base, repeat: "daily", durationMinutes: 1440 }).success).toBe(false);
    expect(maintenanceSchema.safeParse({ ...base, allSites: false }).success).toBe(false);
    expect(maintenanceSchema.safeParse({ ...base, timeZone: "Mars/Base" }).success).toBe(false);
    expect(maintenanceSchema.safeParse({ ...base, startLocal: "2026-13-41T00:00" }).success).toBe(false);
  });

  it("recognises quiet hours, including overnight", () => {
    const overnight = { start: "22:00", end: "07:00", timeZone: "Asia/Kolkata" };
    expect(isQuiet(overnight, at("2026-06-01T17:00:00Z"))).toBe(true); // 22:30
    expect(isQuiet(overnight, at("2026-06-01T01:29:00Z"))).toBe(true); // 06:59
    expect(isQuiet(overnight, at("2026-06-01T01:30:00Z"))).toBe(false); // 07:00
    expect(isQuiet({ start: "12:00", end: "13:00", timeZone: "UTC" }, at("2026-06-01T12:30:00Z"))).toBe(true);
    expect(isQuiet(null, at("2026-06-01T12:30:00Z"))).toBe(false);
  });

  it("treats unreadable rules as 'send everything'", () => {
    expect(parseRules("{broken")).toEqual({ siteIds: null, jobs: true, summary: true, quiet: null });
  });
});

describe("slowdowns", () => {
  const base = { samples: 5000, normalMs: 100, factor: 3, slow: false };
  const recent = (ms: number) => Array.from({ length: 12 }, () => ms);
  it("needs a sustained, noticeable difference from the site's own normal", () => {
    expect(judgeSlowdown({ ...base, recent: recent(500) })).toBe(true);
    expect(judgeSlowdown({ ...base, recent: recent(250) })).toBeNull();
    expect(judgeSlowdown({ ...base, recent: [...recent(100), 9000, 9000] })).toBeNull();
    expect(judgeSlowdown({ ...base, normalMs: 10, recent: recent(150) })).toBeNull();
    expect(judgeSlowdown({ ...base, samples: 100, recent: recent(900) })).toBeNull();
    expect(judgeSlowdown({ ...base, recent: [900, 900] })).toBeNull();
  });
  it("recovers only with a clear margin", () => {
    expect(judgeSlowdown({ ...base, slow: true, recent: recent(290) })).toBeNull();
    expect(judgeSlowdown({ ...base, slow: true, recent: recent(120) })).toBe(false);
  });
});

describe("weekly summary", () => {
  const settings = { ...alertSettingsSchema.parse({ summary: { enabled: true, weekday: 1, hour: 9, timeZone: "UTC" } }), updatedAt: null };
  it("is due once a week, not retroactively and not twice", () => {
    expect(summaryDue(settings, null, at("2026-06-15T08:59:00Z"))).toBeNull(); // Monday, and last week's is too old
    const due = summaryDue(settings, null, at("2026-06-15T09:00:00Z"));
    expect(due?.toISOString()).toBe("2026-06-15T09:00:00.000Z");
    expect(summaryDue(settings, due!.toISOString(), at("2026-06-15T09:01:00Z"))).toBeNull();
    expect(summaryDue({ ...settings, updatedAt: "2026-06-15T09:30:00.000Z" }, null, at("2026-06-15T09:31:00Z"))).toBeNull();
    expect(summaryDue({ ...settings, summary: { ...settings.summary, enabled: false } }, null, at("2026-06-15T09:00:00Z"))).toBeNull();
  });
  it("reads well and never rounds up to 100%", () => {
    expect(
      summaryText(
        [
          { name: "Shop", uptime: 99.9999, latencyMs: 320, incidents: 1, downSeconds: 720 },
          { name: "Blog", uptime: 100, latencyMs: 90, incidents: 0, downSeconds: 0 },
          { name: "New", uptime: null, latencyMs: null, incidents: 0, downSeconds: 0 },
        ],
        2, "2026-06-08", "2026-06-14",
      ),
    ).toBe(
      "2026-06-08 to 2026-06-14\nShop: 99.99% up, 1 incident, 12 min down\nBlog: 100.00% up, no incidents\nNew: no checks ran\nSlowest on average: Shop 320 ms, Blog 90 ms\nMissed or failed jobs: 2",
    );
  });
});

describe("domain watching", () => {
  it("steps through warning levels", () => {
    const now = at("2026-06-01T00:00:00Z");
    expect(expiryThreshold("2026-08-01T00:00:00Z", now)).toBeNull();
    expect(expiryThreshold("2026-06-20T00:00:00Z", now)).toBe(30);
    expect(expiryThreshold("2026-06-06T00:00:00Z", now)).toBe(7);
    expect(expiryThreshold("2026-05-31T00:00:00Z", now)).toBe(0);
    expect(expiryMessage("example.com", "2026-06-02T00:00:00.000Z", now)).toContain("in 1 day.");
    expect(expiryMessage("example.com", "2026-05-31T00:00:00.000Z", now)).toContain("expired on 2026-05-31");
  });

  it("reports a change only once it is seen twice", () => {
    const first = compareRecords({}, {}, { NS: ["a"], MX: [] });
    expect(first).toEqual({ records: { NS: ["a"], MX: [] }, pending: {}, changes: [] });
    const second = compareRecords(first.records, first.pending, { NS: ["b"], MX: [] });
    expect(second).toMatchObject({ records: { NS: ["a"] }, pending: { NS: ["b"] }, changes: [] });
    expect(compareRecords(second.records, second.pending, { NS: ["a"], MX: [] })).toMatchObject({ pending: {}, changes: [] });
    expect(compareRecords(second.records, second.pending, { NS: ["b"], MX: [] })).toEqual({
      records: { NS: ["b"], MX: [] }, pending: {}, changes: ["NS: a → b"],
    });
  });

  const row: DomainRow = {
    siteId: 1, siteName: "Shop", siteUrl: "https://www.example.co.uk/", dnsAddresses: 0, host: null, zone: null, expiresAt: null,
    expiryCheckedAt: null, expiryError: null, alertedThreshold: null, recordsJson: null, pendingJson: null, dnsCheckedAt: null, dnsError: null,
  };
  const network = (answers: { ns?: string; status?: number; expires?: string } = {}) =>
    vi.fn(async (input: string) => {
      const url = new URL(input);
      if (url.host === "data.iana.org") return Response.json({ services: [[["uk"], ["https://rdap.nominet.uk/uk/"]]] });
      if (url.host === "rdap.nominet.uk") {
        if (!url.pathname.endsWith("/domain/example.co.uk")) return new Response("", { status: 404 });
        return Response.json({ events: [{ eventAction: "expiration", eventDate: answers.expires ?? "2026-06-20T00:00:00Z" }] });
      }
      const type = Number(url.searchParams.get("type"));
      if (answers.status) return Response.json({ Status: answers.status });
      if (type === 6) return Response.json({ Status: 0, Authority: [{ name: "example.co.uk", type: 6, data: "x" }] });
      if (type === 2) return Response.json({ Status: 0, Answer: [{ name: "example.co.uk", type: 2, data: answers.ns ?? "NS1.Example.net." }] });
      return Response.json({ Status: 0 });
    });

  it("finds the registered domain, its expiry and its records", async () => {
    const { state, alerts } = await new DomainWatcher(network()).inspect(row, at("2026-06-01T00:00:00Z"));
    expect(state).toMatchObject({ host: "www.example.co.uk", zone: "example.co.uk", expiresAt: "2026-06-20T00:00:00.000Z", alertedThreshold: 30, expiryError: null, dnsError: null });
    expect(JSON.parse(state.recordsJson!)).toEqual({ NS: ["ns1.example.net"], MX: [], CNAME: [] });
    expect(alerts.map((alert) => alert.kind)).toEqual(["domain"]);
    // The same level is not announced again.
    const next = await new DomainWatcher(network()).inspect({ ...row, ...state }, at("2026-06-02T00:00:00Z"));
    expect(next.alerts).toEqual([]);
    const closer = await new DomainWatcher(network()).inspect({ ...row, ...next.state }, at("2026-06-14T00:00:00Z"));
    expect(closer.alerts[0].message).toContain("in 6 days");
    const renewed = await new DomainWatcher(network({ expires: "2027-06-20T00:00:00Z" })).inspect({ ...row, ...closer.state }, at("2026-06-15T01:00:00Z"));
    expect(renewed.state.alertedThreshold).toBeNull();
  });

  it("alerts about changed records but not about failed lookups", async () => {
    const known = { ...row, ...(await new DomainWatcher(network()).inspect(row, at("2026-06-01T00:00:00Z"))).state };
    const broken = await new DomainWatcher(network({ status: 2 })).inspect(known, at("2026-06-01T01:00:00Z"));
    expect(broken.alerts).toEqual([]);
    expect(broken.state.dnsError).toContain("did not answer");
    expect(broken.state.recordsJson).toBe(known.recordsJson);
    const moved = network({ ns: "ns.attacker.example." });
    const seen = await new DomainWatcher(moved).inspect({ ...row, ...broken.state }, at("2026-06-01T02:00:00Z"));
    expect(seen.alerts).toEqual([]);
    const confirmed = await new DomainWatcher(moved).inspect({ ...row, ...seen.state }, at("2026-06-01T02:05:00Z"));
    expect(confirmed.alerts[0].message).toContain("NS: ns1.example.net → ns.attacker.example");
  });

  it("explains why there is nothing to show", async () => {
    const io = await new DomainWatcher(network()).inspect({ ...row, siteUrl: "https://example.io/" }, at("2026-06-01T00:00:00Z"));
    expect(io.state.expiryError).toBe("The .io registry does not publish expiry dates");
    const ip = await new DomainWatcher(network()).inspect({ ...row, siteUrl: "https://192.0.2.7/" }, at("2026-06-01T00:00:00Z"));
    expect(ip.state.dnsError).toContain("IP address");
  });
});

describe("regional confirmation", () => {
  const check: ExecutableHttpCheck = {
    id: 1, siteId: 1, name: "Home", url: "https://shop.example/", method: "GET", headers: [], secretHeaders: [], auth: { type: "none" },
    body: null, bodyType: null, assertions: [{ type: "status", min: 200, max: 299, critical: true }], regions: ["weur", "apac"],
  };
  const run = (confirmFrom?: ConstructorParameters<typeof HttpCheckRunner>[1]["confirmFrom"], patch: Partial<ExecutableHttpCheck> = {}, status = 503) =>
    new HttpCheckRunner(
      { recordHttpCheckResult: async () => true },
      { fetch: async () => new Response("", { status }), confirmFrom },
      { confirmationDelayMs: 0 },
    ).runOne({ ...check, ...patch }, { checkedAt: new Date(), runKey: "x" });

  it("does not call it an outage when another region reaches the site", async () => {
    const result = await run(async (_check, region) => (region === "apac" ? { state: "healthy", message: "" } : { state: "down", message: "x" }));
    expect(result).toMatchObject({ state: "degraded", reason: "regional" });
    expect(result.message).toContain("Reachable from Asia-Pacific");
  });
  it("confirms an outage seen everywhere, and never hides one when regions cannot be asked", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    expect((await run(async () => ({ state: "down", message: "x" }))).message).toContain("also from Western Europe and Asia-Pacific");
    expect(await run(async () => { throw new Error("unavailable"); })).toMatchObject({ state: "down" });
    expect(await run(undefined)).toMatchObject({ state: "down" });
  });
  it("asks nobody when the site is up, no region is chosen or the request changes data", async () => {
    const confirm = vi.fn();
    await run(confirm, {}, 200);
    await run(confirm, { regions: [] });
    await run(confirm, { method: "POST" });
    expect(confirm).not.toHaveBeenCalled();
  });
});

describe("evidence", () => {
  it("removes secrets before cutting the response", () => {
    const secret = "s3cr3t-token-value";
    expect(responseExcerpt("x".repeat(995) + secret, [secret])).not.toContain("s3cr3");
    expect(responseExcerpt(JSON.stringify({ user: { access_token: "abc", name: "Ada" } }))).toBe('{"user":{"access_token":"[REDACTED]","name":"Ada"}}');
    expect(responseExcerpt('<script>window.apiKey = "abc123"; password=hunter2&x=1</script>')).not.toMatch(/abc123|hunter2/);
    expect(responseExcerpt("Service unavailable")).toBe("Service unavailable");
  });
});

describe("activity descriptions", () => {
  it("names the item that changed", () => {
    expect(describeActivity("POST", "/api/sites")).toEqual({ action: "Added site", lookup: undefined });
    expect(describeActivity("DELETE", "/api/sites/3/checks/8")).toEqual({ action: "Deleted check", lookup: { table: "http_checks", id: 8 } });
    expect(describeActivity("PATCH", "/api/sites/3/checks/8/enabled", { enabled: false })?.action).toBe("Paused check");
    expect(describeActivity("POST", "/api/sites/3/checks")?.lookup).toBeUndefined();
    expect(describeActivity("PUT", "/api/channels/2/rules")?.action).toBe("Changed alert channel rules");
    expect(describeActivity("POST", "/api/incidents/4/acknowledge")).toMatchObject({ incidentId: 4 });
    expect(describeActivity("PUT", "/api/access/users/2")?.lookup).toEqual({ table: "users", id: 2 });
    expect(describeActivity("POST", "/api/auth/logout")).toBeNull();
  });
});

import { expect, test, type Page, type Request } from "@playwright/test";

const now = new Date().toISOString();
const rules = { siteIds: null, jobs: true, summary: true, quiet: null };
const site = {
  id: 5, name: "Store", primary_url: "https://shop.example.com/", enabled: 1, current_status: "down", last_checked_at: now, average_latency_ms: 120,
  certificate_expires_at: null, certificate_warning_days: 14, check_count: 1, uptime30d: 99.5, recent_latency: [], slow_since: null, maintenance_until: null,
};
const siteDetail = {
  site: {
    id: 5, name: "Store", primaryUrl: "https://shop.example.com/", enabled: true, currentStatus: "down", certificateExpiresAt: null, certificateError: null,
    certificateWarningDays: 14, sandboxHostsJson: "[]", discoveryEnabled: true, slowFactor: 3, slowSince: null, domainMonitoring: true, dnsAddresses: false, regionsJson: "[]",
  },
  maintenanceUntil: null,
  domain: { zone: "example.com", expiresAt: "2030-01-01T00:00:00.000Z", expiryError: null, recordsJson: '{"NS":["ns1.example.net"],"MX":[]}', dnsCheckedAt: now, dnsError: null },
  checks: [], discoveryCandidates: [], journeys: [], warnings: [], daily: [],
  incidents: [{
    id: 8, opened_at: now, closed_at: null, cause: "HTTP 503", opening_message: "Server error", acknowledged_at: null, acknowledged_by: null, root_cause: null, affected_checks: "[]",
    events: [{ kind: "opened", occurred_at: now, message: "Server error", name: "Store" }],
    notes: [{ id: 2, author: "Ada", body: "Looking into it", public: 1, created_at: now }],
  }],
  results: [{ id: 31, check_id: 1, check_name: "Store", checked_at: now, manual: 0, maintenance: 0, state: "down", reason: "assertion", message: "Status was 503", status_code: 503, latency_ms: 90 }],
};
const status = {
  title: "Acme status", description: "Everything we run", updatedAt: now, overall: "outage",
  sites: [{ name: "Store", status: "outage", uptime30d: 99.5, daily: [] }],
  incidents: [{ site: "Store", openedAt: now, closedAt: null, updates: [{ body: "We are on it", createdAt: now }] }],
  maintenance: [{ name: "Upgrade", sites: ["Store"], activeUntil: null, startsAt: "2030-01-01T10:00:00.000Z", durationMinutes: 60 }],
};

async function mockApi(page: Page, role = "admin") {
  const changes: Request[] = [];
  const responses: Record<string, unknown> = {
    "/api/auth/session": { authenticated: true, user: role === "admin" ? { kind: "owner", name: "Owner", role } : { kind: "user", name: "Vic", role } },
    "/api/dashboard": {
      sites: [site], summary: { total: 1, limit: 10, healthy: 0, activeIncidents: 1, averageLatency: 120 },
      system: { lastRunAt: now, schedulerHealthy: true, emailConfigured: true, alertChannels: 1, lateHeartbeats: [], encryptionConfigured: true, regionsAvailable: true, warnings: [] },
    },
    "/api/channels": { channels: [{ id: 3, kind: "slack", name: "Ops", host: "hooks.slack.com", enabled: true, lastDeliveredAt: null, lastError: null, rules }], email: { rules } },
    "/api/settings/alerts": { reminderMinutes: 0, summary: { enabled: false, weekday: 1, hour: 9, timeZone: "UTC" } },
    "/api/settings/status-page": { enabled: false, title: "Service status", description: "", sites: [{ id: 5, name: "Store", visible: false }] },
    "/api/maintenance": { windows: [] },
    "/api/sites/5": siteDetail,
    "/api/sites/5/results/31": { id: 31, checkName: "Store", url: "https://shop.example.com/", method: "GET", checkedAt: now, state: "down", message: "Status was 503", statusCode: 503, latencyMs: 90, assertionsJson: '[{"passed":false,"message":"Status was 503"}]', excerpt: "Upstream unavailable" },
    "/api/access/users": { users: [] },
    "/api/access/keys": { keys: [] },
    "/api/access/activity": { entries: [{ id: 1, occurredAt: now, actor: "Ada", action: "Added site", target: "Store" }] },
  };
  await page.route("**/api/**", async (route) => {
    const request = route.request();
    const { pathname } = new URL(request.url());
    if (request.method() !== "GET") {
      changes.push(request);
      if (pathname === "/api/access/keys") return route.fulfill({ status: 201, json: { id: 1, key: "bcn_example" } });
      if (pathname === "/api/import") return route.fulfill({ status: 200, json: { created: { sites: 2, checks: 0 }, notes: ['"Orders" is paused until you enter its credentials again'] } });
      return route.fulfill({ status: 200, json: { ok: true } });
    }
    const json = responses[pathname];
    return route.fulfill(json ? { status: 200, json } : { status: 404, json: { error: "Not mocked" } });
  });
  return changes;
}

test("shows the public status page without a session", async ({ page }) => {
  const requested: string[] = [];
  await page.route("**/api/**", (route) => {
    requested.push(new URL(route.request().url()).pathname);
    return route.fulfill({ status: 200, json: status });
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/status");
  await expect(page.getByRole("heading", { name: "Acme status" })).toBeVisible();
  await expect(page.getByText("Some systems are down")).toBeVisible();
  await expect(page.getByText("We are on it")).toBeVisible();
  await expect(page.getByText("Upgrade")).toBeVisible();
  expect(new Set(requested)).toEqual(new Set(["/api/status"]));
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});

test("plans maintenance and publishes the status page", async ({ page }) => {
  const changes = await mockApi(page);
  await page.goto("/maintenance");
  await page.getByLabel("What is happening").fill("Database upgrade");
  await page.getByLabel("Store").check();
  await page.getByLabel("Starts").fill("2030-05-01T22:00");
  await page.getByLabel("Repeats").selectOption("weekly");
  await page.getByLabel("Time zone").selectOption("UTC");
  await page.getByRole("button", { name: "Add window" }).click();
  await expect.poll(() => changes.length).toBe(1);
  expect(changes[0].postDataJSON()).toEqual({ name: "Database upgrade", allSites: false, siteIds: [5], startLocal: "2030-05-01T22:00", timeZone: "UTC", durationMinutes: 60, repeat: "weekly", announce: true });

  await page.getByRole("link", { name: "Status page", exact: true }).click();
  await page.getByLabel("Publish the page").check();
  await page.getByLabel("Store").check();
  await page.getByRole("button", { name: "Save status page" }).click();
  await expect.poll(() => changes.length).toBe(2);
  expect(changes[1].postDataJSON()).toEqual({ enabled: true, title: "Service status", description: "", siteIds: [5] });
});

test("sets alert rules, quiet hours and reminders", async ({ page }) => {
  const changes = await mockApi(page);
  await page.goto("/alerts");
  await page.getByRole("button", { name: "Rules for Ops" }).click();
  const form = page.getByRole("form", { name: "Rules for Ops" });
  await form.getByLabel("Sites").selectOption("some");
  await form.getByLabel("Missed and failed jobs").uncheck();
  await form.getByLabel("Quiet hours").check();
  await form.getByLabel("Time zone").selectOption("UTC");
  await form.getByRole("button", { name: "Save rules" }).click();
  await expect.poll(() => changes.length).toBe(1);
  expect(new URL(changes[0].url()).pathname).toBe("/api/channels/3/rules");
  expect(changes[0].postDataJSON()).toEqual({ siteIds: [5], jobs: false, summary: true, quiet: { start: "22:00", end: "07:00", timeZone: "UTC" } });

  await page.getByLabel("Remind while a site is still down").selectOption("60");
  await page.getByRole("button", { name: "Save follow-ups" }).click();
  await expect.poll(() => changes.length).toBe(2);
  expect(changes[1].postDataJSON()).toMatchObject({ reminderMinutes: 60 });
});

test("handles an incident and shows what a check saw", async ({ page }) => {
  const changes = await mockApi(page);
  await page.goto("/monitors/5");
  await expect(page.getByText("ns1.example.net")).toBeVisible();
  await page.getByRole("button", { name: "Details of Store: down" }).click();
  await expect(page.getByRole("dialog")).toContainText("Upstream unavailable");
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toBeHidden();

  await page.getByRole("button", { name: "Incidents" }).click();
  await page.getByRole("button", { name: "Acknowledge" }).click();
  await page.getByLabel("Add a note").fill("Restarted the server");
  await page.getByLabel("Show on the public status page").check();
  await page.getByRole("button", { name: "Add note" }).click();
  await expect(page.getByLabel("Add a note")).toHaveValue("");
  await page.getByLabel("What caused it").fill("Full disk");
  await page.getByRole("button", { name: "Save cause" }).click();
  await expect.poll(() => changes.length).toBe(3);
  expect(changes.map((request) => request.postDataJSON())).toEqual([{ acknowledged: true }, { body: "Restarted the server", public: true }, { rootCause: "Full disk" }]);
});

test("adds a team member and an API key, and imports a backup", async ({ page }) => {
  const changes = await mockApi(page);
  await page.goto("/settings");
  await expect(page.getByText("Added site: Store")).toBeVisible();
  const member = page.locator("form").filter({ hasText: "New team member" });
  await member.getByLabel("Name", { exact: true }).fill("Ada");
  await member.getByLabel("Username").fill("ada");
  await member.getByLabel("First password").fill("a long enough password");
  await member.getByRole("button", { name: "Add team member" }).click();
  await expect.poll(() => changes.length).toBe(1);
  expect(changes[0].postDataJSON()).toEqual({ name: "Ada", username: "ada", role: "viewer", password: "a long enough password" });

  await page.getByPlaceholder("Deploy pipeline").fill("CI");
  await page.getByRole("button", { name: "Create key" }).click();
  await expect(page.getByLabel("New API key")).toHaveValue("bcn_example");

  await page.getByLabel("Backup file").setInputFiles({ name: "backup.json", mimeType: "application/json", buffer: Buffer.from('{"format":"beacon-backup"}') });
  await page.getByRole("button", { name: "Import backup" }).click();
  await expect(page.getByText("Imported 2 sites.")).toBeVisible();
  await expect(page.getByText(/"Orders" is paused/)).toBeVisible();

  const download = page.waitForEvent("download");
  await page.getByRole("button", { name: "Download backup" }).click();
  expect((await download).suggestedFilename()).toMatch(/^beacon-backup-.*\.json$/);
});

test("offers viewers nothing they are not allowed to do", async ({ page }) => {
  await mockApi(page, "viewer");
  await page.goto("/");
  await expect(page.getByText("View only")).toBeVisible();
  await expect(page.getByRole("button", { name: "Add site" })).toBeHidden();
  await expect(page.getByRole("switch")).toBeHidden();
  await page.getByRole("link", { name: "Alerts", exact: true }).click();
  await expect(page.getByText("Ops")).toBeVisible();
  await expect(page.getByRole("button", { name: "Add channel" })).toBeHidden();
  await expect(page.getByRole("button", { name: "Rules for Ops" })).toBeHidden();
  await page.getByRole("link", { name: "Settings", exact: true }).click();
  await expect(page.getByRole("button", { name: "Change password" })).toBeVisible();
  await expect(page.getByText("New team member")).toBeHidden();
  await page.goto("/monitors/5");
  await page.getByRole("button", { name: "Incidents" }).click();
  await expect(page.getByText("Looking into it")).toBeVisible();
  await expect(page.getByRole("button", { name: "Acknowledge" })).toBeHidden();
});

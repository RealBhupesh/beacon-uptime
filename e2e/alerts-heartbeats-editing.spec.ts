import { expect, test, type Page, type Request } from "@playwright/test";

const system = { lastRunAt: new Date().toISOString(), schedulerHealthy: true, emailConfigured: false, alertChannels: 1, lateHeartbeats: ["Nightly backup"], encryptionConfigured: true, warnings: [] };
const summary = { total: 0, limit: 10, healthy: 0, activeIncidents: 0, averageLatency: null };
const slack = { id: 3, kind: "slack", name: "Ops", host: "hooks.slack.com", enabled: true, lastDeliveredAt: null, lastError: null };
const heartbeat = {
  id: 7, name: "Nightly backup", token: "a".repeat(48), periodSeconds: 86_400, graceSeconds: 3600, enabled: true,
  currentStatus: "down", lastPingAt: "2026-06-13T03:00:00.000Z",
  events: [{ kind: "missed", occurredAt: "2026-06-14T04:00:00.000Z", message: "No ping received" }],
};
const siteDetail = {
  site: {
    id: 5, name: "Store", primaryUrl: "https://sandbox.example.com/", enabled: true, currentStatus: "healthy", certificateExpiresAt: null,
    certificateError: null, certificateWarningDays: 14, sandboxHostsJson: '["sandbox.example.com"]', discoveryEnabled: true,
  },
  checks: [{
    id: 9, siteId: 5, kind: "manual", name: "Orders", url: "https://sandbox.example.com/orders", method: "GET", enabled: true,
    currentStatus: "healthy", lastCheckedAt: null, lastLatencyMs: null, lastReason: null, discoverySource: null, confidence: null,
    headersJson: "[]", body: null, bodyType: null, credentialsConfigured: true,
    assertionsJson: '[{"type":"status","min":200,"max":204,"critical":true}]',
  }],
  discoveryCandidates: [], incidents: [], warnings: [], daily: [], results: [],
  journeys: [{
    id: 4, name: "Login", enabled: true, currentStatus: "unknown", lastRunAt: null, lastDurationMs: null, lastMessage: null, secretsConfigured: true,
    steps: [
      { id: 1, position: 0, type: "navigate", configJson: '{"type":"navigate","url":"https://sandbox.example.com/"}' },
      { id: 2, position: 1, type: "fill", configJson: '{"type":"fill","locator":{"strategy":"label","value":"Password"},"secretKey":"step_1"}' },
    ],
  }],
};

async function mockApi(page: Page): Promise<Request[]> {
  const changes: Request[] = [];
  const responses: Record<string, unknown> = {
    "/api/auth/session": { authenticated: true },
    "/api/dashboard": { sites: [], summary, system },
    "/api/channels": { channels: [slack] },
    "/api/heartbeats": { heartbeats: [heartbeat] },
    "/api/sites/5": siteDetail,
  };
  await page.route("**/api/**", async (route) => {
    const request = route.request();
    if (request.method() !== "GET") {
      changes.push(request);
      return route.fulfill({ status: 200, json: { ok: true } });
    }
    const json = responses[new URL(request.url()).pathname];
    return route.fulfill(json ? { status: 200, json } : { status: 404, json: { error: "Not mocked" } });
  });
  return changes;
}

test("adds and edits alert channels without asking for the saved address", async ({ page }) => {
  const changes = await mockApi(page);
  await page.goto("/");
  await expect(page.getByText("A job needs attention")).toBeVisible();
  await expect(page.getByText("Alerts are off")).toBeHidden();
  await page.getByRole("link", { name: "Alerts", exact: true }).click();

  await page.getByLabel("Type").selectOption("discord");
  await page.getByLabel("Channel name").fill("Team");
  await page.getByLabel("Webhook URL").fill("https://discord.com/api/webhooks/1/x");
  await page.getByRole("button", { name: "Add channel" }).click();
  await expect.poll(() => changes.length).toBe(1);
  expect(changes[0].postDataJSON()).toEqual({ kind: "discord", name: "Team", url: "https://discord.com/api/webhooks/1/x" });

  await page.getByRole("button", { name: "Edit Ops" }).click();
  await page.getByLabel("Channel name").fill("On call");
  await page.getByRole("button", { name: "Save changes" }).click();
  await expect.poll(() => changes.length).toBe(2);
  expect(changes[1].method()).toBe("PUT");
  expect(changes[1].postDataJSON()).toEqual({ kind: "slack", name: "On call" });
});

test("creates a heartbeat and shows its address on a phone", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const changes = await mockApi(page);
  await page.goto("/");
  await page.getByRole("link", { name: "Heartbeats", exact: true }).click();
  await expect(page.getByLabel("Address for Nightly backup")).toHaveValue(new RegExp(`/api/ping/${heartbeat.token}$`));
  await expect(page.getByText("Ping missed")).toBeVisible();

  await page.getByLabel("Job name").fill("Reports");
  await page.getByLabel("Runs every", { exact: true }).fill("6");
  await page.getByLabel("Runs every unit").selectOption("hours");
  await page.getByRole("button", { name: "Add heartbeat" }).click();
  await expect.poll(() => changes.length).toBe(1);
  expect(changes[0].postDataJSON()).toEqual({ name: "Reports", periodSeconds: 21_600, graceSeconds: 3600 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});

test("edits API tests and journeys while keeping saved secrets", async ({ page }) => {
  const changes = await mockApi(page);
  await page.goto("/monitors/5");
  await page.getByRole("button", { name: "API Tests" }).click();
  await page.getByRole("button", { name: "Edit Orders" }).click();
  await expect(page.getByLabel("Authentication")).toHaveValue("keep");
  await page.getByLabel("Highest accepted status").fill("299");
  await page.getByRole("button", { name: "Save changes" }).click();
  await expect.poll(() => changes.length).toBe(1);
  expect(new URL(changes[0].url()).pathname).toBe("/api/sites/5/checks/9");
  const saved = changes[0].postDataJSON();
  expect(saved).toMatchObject({ assertions: [{ type: "status", min: 200, max: 299 }] });
  expect(saved).not.toHaveProperty("auth");

  await page.getByRole("button", { name: "Journeys" }).click();
  await page.getByRole("button", { name: "Edit Login" }).click();
  await expect(page.getByLabel("Secret value")).toHaveValue("");
  await page.getByLabel("Journey name").fill("Sign in");
  await page.getByRole("button", { name: "Save changes" }).click();
  await expect.poll(() => changes.length).toBe(2);
  expect(changes[1].postDataJSON()).toMatchObject({ name: "Sign in", steps: [{}, { secretKey: "step_1" }], secrets: {} });
});

import { expect, test, type Page, type Request } from "@playwright/test";

const check = {
  id: 9, siteId: 5, kind: "port", name: "Mail server", url: "tls://mail.example.com:465", method: "TCP", enabled: true,
  currentStatus: "down", lastCheckedAt: null, lastLatencyMs: null, lastReason: null, discoverySource: null, confidence: null,
  headersJson: "[]", body: null, bodyType: null, credentialsConfigured: false, assertionsJson: '[{"type":"text","value":"220","critical":true}]',
};
const result = {
  id: 31, check_id: 9, check_name: "Mail server", check_kind: "port", checked_at: "2026-06-14T04:00:00.000Z", manual: 0, state: "down",
  reason: "assertion_failed", message: "Connected with TLS, but the greeting does not contain the expected text", status_code: null, latency_ms: 40,
};
const siteDetail = {
  site: {
    id: 5, name: "Store", primaryUrl: "https://store.example.com/", enabled: true, currentStatus: "down", certificateExpiresAt: null,
    certificateError: null, certificateWarningDays: 14, sandboxHostsJson: "[]", discoveryEnabled: true,
  },
  checks: [check], discoveryCandidates: [], incidents: [], warnings: [], daily: [], results: [result], journeys: [],
};

async function mockApi(page: Page, role = "admin"): Promise<Request[]> {
  const changes: Request[] = [];
  const responses: Record<string, unknown> = {
    "/api/auth/session": { authenticated: true, user: { kind: "user", name: "Vera", role } },
    "/api/sites/5": siteDetail,
    "/api/sites/5/results/31": {
      id: 31, checkName: "Mail server", url: check.url, method: "TCP", checkedAt: result.checked_at, state: "down", message: result.message,
      statusCode: null, latencyMs: 40, assertionsJson: '[{"type":"text","critical":true,"passed":false,"message":"Greeting contains \\"220\\""}]', excerpt: "554 no",
    },
  };
  await page.route("**/api/**", async (route) => {
    const request = route.request();
    if (request.method() !== "GET") {
      changes.push(request);
      return route.fulfill({ status: 200, json: { state: "healthy", message: "Connected with TLS", latencyMs: 12 } });
    }
    const json = responses[new URL(request.url()).pathname];
    return route.fulfill(json ? { status: 200, json } : { status: 404, json: { error: "Not mocked" } });
  });
  return changes;
}

test("adds, edits, tests, pauses and deletes port checks on a phone", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const changes = await mockApi(page);
  await page.goto("/monitors/5");
  await page.getByRole("button", { name: "Ports" }).click();
  await page.getByLabel("Check name").fill("Database");
  await page.getByLabel("Host", { exact: true }).fill("db.example.com");
  await page.getByLabel("Port", { exact: true }).fill("25");
  await expect(page.getByRole("alert")).toContainText("Cloudflare blocks port 25");
  await expect(page.getByRole("button", { name: "Save port check" })).toBeDisabled();
  await page.getByLabel("Port", { exact: true }).fill("5432");
  await page.getByRole("button", { name: "Save port check" }).click();
  await expect.poll(() => changes.length).toBe(1);
  expect(new URL(changes[0].url()).pathname).toBe("/api/sites/5/ports");
  expect(changes[0].postDataJSON()).toEqual({ name: "Database", host: "db.example.com", port: 5432, tls: false, expectText: null });

  await page.getByRole("button", { name: "Edit Mail server" }).click();
  await expect(page.getByLabel("Connect with TLS")).toBeChecked();
  await page.getByLabel("Greeting must contain").fill("ESMTP");
  await page.getByRole("button", { name: "Save changes" }).click();
  await expect.poll(() => changes.length).toBe(2);
  expect(changes[1].method()).toBe("PUT");
  expect(changes[1].postDataJSON()).toEqual({ name: "Mail server", host: "mail.example.com", port: 465, tls: true, expectText: "ESMTP" });
  await expect(page.getByLabel("Check name")).toHaveValue("");

  await page.getByRole("button", { name: "Test Mail server now" }).click();
  await expect(page.getByText("healthy · Connected with TLS · 12 ms")).toBeVisible();
  await page.getByRole("button", { name: "Pause Mail server" }).click();
  page.on("dialog", (dialog) => dialog.accept());
  await page.getByRole("button", { name: "Delete Mail server" }).click();
  await expect.poll(() => changes.map((change) => `${change.method()} ${new URL(change.url()).pathname}`).slice(2)).toEqual([
    "POST /api/sites/5/checks/9/test", "PATCH /api/sites/5/checks/9/enabled", "DELETE /api/sites/5/checks/9",
  ]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await page.screenshot({ path: test.info().outputPath("ports.png"), fullPage: true });
});

test("shows a viewer the port checks and their evidence, but no controls", async ({ page }) => {
  await mockApi(page, "viewer");
  await page.goto("/monitors/5");
  await page.getByRole("button", { name: "Details of Mail server: down" }).click();
  await expect(page.getByRole("dialog")).toContainText("554 no");
  await expect(page.getByRole("dialog")).not.toContainText("HTTP");
  await page.getByRole("button", { name: "Close" }).click();
  await page.getByRole("button", { name: "Ports" }).click();
  await expect(page.getByText("mail.example.com:465")).toBeVisible();
  await expect(page.getByLabel("Check name")).toBeHidden();
  await expect(page.getByRole("button", { name: "Edit Mail server" })).toBeHidden();
});

test("keeps what is typed while a port check is being saved", async ({ page }) => {
  await mockApi(page);
  let finish = () => {};
  const held = new Promise<void>((resolve) => { finish = resolve; });
  await page.route("**/api/sites/5/ports", async (route) => {
    await held;
    await route.fulfill({ status: 200, json: { ok: true } });
  });
  await page.goto("/monitors/5");
  await page.getByRole("button", { name: "Ports" }).click();
  const name = page.getByLabel("Check name");
  const save = page.getByRole("button", { name: "Save port check" });
  await name.fill("Database");
  await page.getByLabel("Host", { exact: true }).fill("db.example.com");
  await page.getByLabel("Port", { exact: true }).fill("5432");
  await save.click();
  await expect(save).toBeDisabled();
  await name.fill("Cache");
  finish();
  await expect(save).toBeEnabled();
  await expect(name).toHaveValue("Cache");
});

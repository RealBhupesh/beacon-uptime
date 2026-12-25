import { expect, test, type Page } from "@playwright/test";

const siteDetail = {
  site: {
    id: 5,
    name: "Sandbox Store",
    primaryUrl: "https://sandbox.example.com/",
    enabled: true,
    currentStatus: "degraded",
    certificateExpiresAt: "2026-12-01T00:00:00.000Z",
    certificateError: null,
    certificateWarningDays: 14,
    sandboxHostsJson: '["sandbox.example.com"]',
    discoveryEnabled: true,
  },
  checks: [
    {
      id: 1,
      siteId: 5,
      kind: "primary",
      name: "Sandbox Store",
      url: "https://sandbox.example.com/",
      method: "GET",
      enabled: true,
      currentStatus: "healthy",
      lastCheckedAt: "2026-06-13T10:00:00.000Z",
      lastLatencyMs: 122,
      lastReason: "healthy",
      discoverySource: null,
      confidence: null,
    },
    {
      id: 2,
      siteId: 5,
      kind: "discovered",
      name: "/api/health",
      url: "https://sandbox.example.com/api/health",
      method: "GET",
      enabled: true,
      currentStatus: "degraded",
      lastCheckedAt: "2026-06-13T10:00:00.000Z",
      lastLatencyMs: 880,
      lastReason: "assertion_failed",
      discoverySource: "openapi",
      confidence: 100,
    },
  ],
  discoveryCandidates: [
    { id: 4, normalizedUrl: "https://sandbox.example.com/orders", method: "POST", source: "openapi", confidence: 50, decision: "suggested" },
  ],
  journeys: [],
  incidents: [],
  warnings: [{ id: 1, kind: "queue", message: "One optional check was delayed", occurredAt: "2026-06-13T10:00:00.000Z" }],
  daily: [{ day: new Date().toISOString().slice(0, 10), total: 400, up: 399 }],
  results: [
    { id: 1, check_id: 1, check_name: "Sandbox Store", check_kind: "primary", checked_at: "2026-06-13T10:00:00.000Z", manual: 0, state: "healthy", reason: "healthy", message: "Healthy", status_code: 200, latency_ms: 122 },
  ],
};

async function mockAuthenticatedSite(page: Page) {
  await page.route("**/api/**", async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === "/api/auth/session") return route.fulfill({ status: 200, json: { authenticated: true } });
    if (url.pathname === "/api/sites/5") return route.fulfill({ status: 200, json: siteDetail });
    if (url.pathname.endsWith("/test")) return route.fulfill({ status: 200, json: { state: "healthy", message: "Completed", latencyMs: 90, durationMs: 410 } });
    if (route.request().method() !== "GET") return route.fulfill({ status: 200, json: { ok: true } });
    return route.fulfill({ status: 404, json: { error: "Not mocked" } });
  });
}

test("navigates the complete monitoring surface", async ({ page }) => {
  await mockAuthenticatedSite(page);
  await page.goto("/monitors/5");

  await expect(page.getByRole("heading", { name: "Sandbox Store" })).toBeVisible();
  await expect(page.getByText("Monitoring needs attention")).toBeVisible();
  await expect(page.getByText("99.75%", { exact: true })).toBeVisible();

  await page.getByRole("button", { name: "Endpoints" }).click();
  await expect(page.getByRole("heading", { name: "2 active signals" })).toBeVisible();
  await expect(page.getByText("POST /orders")).toBeVisible();

  await page.getByRole("button", { name: "API Tests" }).click();
  await expect(page.getByRole("heading", { name: "Probe a private contract." })).toBeVisible();

  await page.getByRole("button", { name: "Journeys" }).click();
  await expect(page.getByRole("heading", { name: "Walk the checkout path." })).toBeVisible();
  await expect(page.getByText("Allowed hosts: sandbox.example.com")).toBeVisible();

  await page.getByRole("button", { name: "Incidents" }).click();
  await expect(page.getByRole("heading", { name: "Site incidents" })).toBeVisible();

  await page.getByRole("button", { name: "Settings" }).click();
  await expect(page.getByRole("heading", { name: "Control the boundary." })).toBeVisible();
});

test("keeps detail controls usable on a narrow viewport", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await mockAuthenticatedSite(page);
  await page.goto("/monitors/5");
  await expect(page.getByRole("heading", { name: "Sandbox Store" })).toBeVisible();
  await page.getByRole("button", { name: "Endpoints" }).click();
  await expect(page.getByRole("heading", { name: "2 active signals" })).toBeVisible();
  await expect(page.locator("body")).not.toHaveCSS("overflow-x", "scroll");
});

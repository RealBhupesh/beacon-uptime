import { expect, test } from "@playwright/test";

const system = { lastRunAt: new Date().toISOString(), schedulerHealthy: true, emailConfigured: true, alertChannels: 0, lateHeartbeats: [], encryptionConfigured: true, warnings: [] };

test("logs in and renders the empty control room", async ({ page }) => {
  let authenticated = false;
  await page.route("**/api/**", async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === "/api/auth/session") {
      return route.fulfill({ status: authenticated ? 200 : 401, json: authenticated ? { authenticated: true } : { error: "Unauthorized" } });
    }
    if (url.pathname === "/api/auth/login") {
      authenticated = true;
      return route.fulfill({ status: 200, json: { authenticated: true } });
    }
    if (url.pathname === "/api/dashboard") {
      return route.fulfill({
        status: 200,
        json: { sites: [], summary: { total: 0, limit: 10, healthy: 0, activeIncidents: 0, averageLatency: null }, system },
      });
    }
    return route.fulfill({ status: 404, json: { error: "Not mocked" } });
  });

  await page.goto("/");
  await page.getByLabel("Admin password").fill("correct horse battery staple");
  await page.getByRole("button", { name: "Enter control room" }).click();

  await expect(page.getByRole("heading", { name: "Infrastructure, clearly monitored." })).toBeVisible();
  await expect(page.getByRole("heading", { name: "No signals yet" })).toBeVisible();
});

test("creates a site and starts discovery", async ({ page }) => {
  let created = false;
  await page.route("**/api/**", async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === "/api/auth/session") return route.fulfill({ status: 200, json: { authenticated: true } });
    if (url.pathname === "/api/dashboard") {
      return route.fulfill({
        status: 200,
        json: {
          sites: created ? [{
            id: 1,
            name: "Shop",
            primary_url: "https://shop.example/",
            enabled: 1,
            current_status: "unknown",
            last_checked_at: null,
            average_latency_ms: null,
            certificate_expires_at: null,
            certificate_warning_days: 14,
            check_count: 1,
            uptime30d: null,
            recent_latency: [],
          }] : [],
          summary: { total: created ? 1 : 0, limit: 10, healthy: 0, activeIncidents: 0, averageLatency: null },
          system,
        },
      });
    }
    if (url.pathname === "/api/sites" && route.request().method() === "POST") {
      created = true;
      return route.fulfill({ status: 201, json: { site: { id: 1 }, discovery: { activated: 1 } } });
    }
    return route.fulfill({ status: 404, json: { error: "Not mocked" } });
  });

  await page.goto("/");
  await page.getByRole("button", { name: "Add site" }).click();
  await page.getByLabel("Display name").fill("Shop");
  await page.getByLabel("Website address").fill("https://shop.example");
  await page.getByRole("button", { name: "Save site and scan" }).click();
  await expect(page.getByRole("heading", { name: "Shop" })).toBeVisible();
});

test("shows why an action failed and returns to login when the session expires", async ({ page }) => {
  let authenticated = true;
  await page.route("**/api/**", async (route) => {
    const url = new URL(route.request().url());
    if (!authenticated) return route.fulfill({ status: 401, json: { error: "Unauthorized" } });
    if (url.pathname === "/api/auth/session") return route.fulfill({ status: 200, json: { authenticated: true } });
    if (url.pathname === "/api/dashboard") {
      return route.fulfill({
        status: 200,
        json: {
          sites: [],
          summary: { total: 0, limit: 10, healthy: 0, activeIncidents: 0, averageLatency: null },
          system: { ...system, schedulerHealthy: false, emailConfigured: false },
        },
      });
    }
    return route.fulfill({ status: 400, json: { error: "Validation failed", fields: { form: ["Target must use a public host"] } } });
  });

  await page.goto("/");
  await expect(page.getByText("Alerts are off")).toBeVisible();
  await expect(page.getByText("Checks are not running")).toBeVisible();

  await page.getByRole("button", { name: "Add site" }).click();
  await page.getByLabel("Display name").fill("Local");
  await page.getByLabel("Website address").fill("https://localhost");
  await page.getByRole("button", { name: "Save site and scan" }).click();
  await expect(page.getByRole("alert")).toHaveText("Target must use a public host");
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toBeHidden();

  authenticated = false;
  await page.getByRole("button", { name: "Send a test alert" }).click();
  await expect(page.getByLabel("Admin password")).toBeVisible();
});

test("explains an unavailable backend instead of asking for a password", async ({ page }) => {
  await page.route("**/api/**", (route) => route.fulfill({ status: 503, json: { error: "Beacon is not configured: SESSION_SECRET is missing" } }));
  await page.goto("/");
  await expect(page.getByText("SESSION_SECRET is missing")).toBeVisible({ timeout: 15_000 });
  await expect(page.getByLabel("Admin password")).toBeHidden();
});

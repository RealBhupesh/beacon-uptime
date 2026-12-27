import { expect, test, type Page, type Request } from "@playwright/test";

const now = new Date().toISOString();
const site = (id: number, name: string, patch: object = {}) => ({
  id, name, primary_url: `https://${name.toLowerCase().replaceAll(" ", "-")}.example/`, enabled: 1, current_status: "healthy", last_checked_at: now, average_latency_ms: 100,
  certificate_expires_at: null, certificate_warning_days: 14, check_count: 1, uptime30d: 100, recent_latency: [90, 110], slow_since: null, maintenance_until: null,
  labels_json: "[]", check_interval_minutes: 1, ...patch,
});
const sites = [
  site(1, "Blog", { labels_json: '["client A"]', average_latency_ms: 400, check_interval_minutes: 15 }),
  site(2, "Shop", { labels_json: '["production","client A"]', current_status: "down" }),
  site(3, "Archive", { labels_json: '["an unusually long label"]', enabled: 0 }),
];
const detail = {
  site: {
    id: 1, name: "Blog", primaryUrl: "https://blog.example/", enabled: true, currentStatus: "healthy", certificateExpiresAt: null, certificateError: null,
    certificateWarningDays: 14, sandboxHostsJson: "[]", discoveryEnabled: true, labelsJson: '["client A"]', checkIntervalMinutes: 15,
  },
  checks: [], discoveryCandidates: [], journeys: [], incidents: [], warnings: [], daily: [], results: [],
};

async function mockApi(page: Page, role = "admin") {
  const changes: Request[] = [];
  await page.route("**/api/**", async (route) => {
    const request = route.request();
    const { pathname } = new URL(request.url());
    if (request.method() !== "GET") {
      changes.push(request);
      return route.fulfill({ json: { changed: [{ id: 1 }, { id: 2 }] } });
    }
    if (pathname === "/api/auth/session") return route.fulfill({ json: { authenticated: true, user: { kind: "user", name: "Vic", role } } });
    if (pathname === "/api/dashboard") return route.fulfill({ json: {
      sites, summary: { total: 3, limit: 10, healthy: 1, activeIncidents: 1, averageLatency: 250 },
      system: { lastRunAt: now, schedulerHealthy: true, emailConfigured: true, alertChannels: 1, lateHeartbeats: [], encryptionConfigured: true, warnings: [] },
    } });
    if (pathname === "/api/sites/1") return route.fulfill({ json: detail });
    return route.fulfill({ status: 404, json: { error: "Not mocked" } });
  });
  return changes;
}
const cards = (page: Page) => page.locator(".monitor-card h3");

test("filters and sorts the dashboard and keeps the choice in the address", async ({ page }) => {
  await mockApi(page);
  await page.goto("/");
  await expect(cards(page)).toHaveText(["Shop", "Blog", "Archive"]);
  await expect(page.getByText("Checks running")).toBeVisible();

  await page.getByRole("combobox", { name: "Label", exact: true }).selectOption("client A");
  await page.getByLabel("Sort by").selectOption("Slowest first");
  await expect(cards(page)).toHaveText(["Blog", "Shop"]);
  await page.getByLabel("Search").pressSequentially("shop.ex");
  await expect(cards(page)).toHaveText(["Shop"]);
  await expect(page).toHaveURL("/?q=shop.ex&label=client+A&sort=slowest");

  await page.reload();
  await expect(page.getByLabel("Search")).toHaveValue("shop.ex");
  await expect(cards(page)).toHaveText(["Shop"]);
  await page.getByRole("combobox", { name: "Status", exact: true }).selectOption("Paused");
  await expect(page.getByRole("heading", { name: "No sites match" })).toBeVisible();
  await page.getByRole("link", { name: "Show all sites" }).click();
  await expect(page).toHaveURL("/");
  await expect(page.getByLabel("Search")).toHaveValue("");
  await expect(cards(page)).toHaveCount(3);
});

test("returns to the filtered dashboard from a site", async ({ page }) => {
  await mockApi(page);
  await page.goto("/?status=healthy");
  await page.getByRole("link", { name: /Blog/ }).click();
  await expect(page.getByText("Checked every 15 minutes")).toBeVisible();
  await page.getByRole("link", { name: "All sites" }).click();
  await expect(page).toHaveURL("/?status=healthy");
});

test("pauses only the sites shown, after a confirmation", async ({ page }) => {
  const changes = await mockApi(page);
  await page.goto("/?label=client+A");
  const pause = page.getByRole("button", { name: "Pause 2 sites" });
  page.once("dialog", (dialog) => dialog.dismiss());
  await pause.click();
  expect(changes).toHaveLength(0);
  page.once("dialog", (dialog) => {
    expect(dialog.message()).toContain("Shop, Blog");
    return dialog.accept();
  });
  await pause.click();
  await expect(page.getByText("Paused 2 sites.")).toBeVisible();
  expect(changes).toHaveLength(1);
  expect(new URL(changes[0].url()).pathname).toBe("/api/sites/enabled");
  expect(changes[0].postDataJSON()).toEqual({ ids: [2, 1], enabled: false });
});

test("sets labels and interval when adding and editing a site", async ({ page }) => {
  const changes = await mockApi(page);
  await page.goto("/");
  await page.getByRole("button", { name: "Add site" }).click();
  await page.getByLabel("Display name").fill("New");
  await page.getByLabel("Website address").fill("https://new.example");
  await page.getByLabel(/^Labels/).fill("production, client B");
  await page.getByLabel("Check this site").selectOption("every 30 minutes");
  await page.getByRole("button", { name: "Save site and scan" }).click();
  await expect.poll(() => changes[0]?.postDataJSON()).toMatchObject({ labels: ["production", "client B"], checkIntervalMinutes: 30 });

  await page.goto("/monitors/1");
  await page.getByRole("button", { name: "Settings" }).click();
  await expect(page.getByLabel(/^Labels/)).toHaveValue("client A");
  await page.getByLabel("Check this site").selectOption("every hour");
  await page.getByRole("button", { name: "Save configuration" }).click();
  await expect.poll(() => changes[1]?.postDataJSON()).toMatchObject({ labels: ["client A"], checkIntervalMinutes: 60 });
});

test("lets viewers filter on a phone but not change anything", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await mockApi(page, "viewer");
  await page.goto("/");
  await page.getByRole("combobox", { name: "Status", exact: true }).selectOption("Problems");
  await expect(cards(page)).toHaveText(["Shop"]);
  await expect(page.getByRole("button", { name: /^(Pause|Resume)/ })).toHaveCount(0);
  await page.getByRole("combobox", { name: "Status", exact: true }).selectOption("Any status");
  await expect(cards(page)).toHaveCount(3);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
});

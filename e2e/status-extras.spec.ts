import { expect, test, type Page, type Request } from "@playwright/test";
import { renderBadge } from "../src/worker/domain/status-badge";

const now = new Date().toISOString();
const announcement = { id: 4, uid: "u", name: "Payments delayed", body: "Card payments take longer.\nNothing is lost.", severity: "outage", endsAt: "2030-01-01T10:00:30.000Z", createdAt: now, updatedAt: now, active: true };
const status = {
  title: "Acme status", description: "", updatedAt: now, overall: "outage",
  announcements: [announcement, { ...announcement, name: "x".repeat(120), severity: "info", endsAt: null }],
  sites: [{ name: "Store", status: "operational", uptime30d: 100, daily: [] }], incidents: [], maintenance: [],
};
const settings = { enabled: true, title: "Acme status", description: "", sites: [{ id: 5, name: "Store", visible: true, badgeKey: "ab12ab12ab12ab12" }, { id: 6, name: "Internal", visible: false, badgeKey: "cd34" }] };

async function mockApi(page: Page, role = "admin") {
  const changes: Request[] = [];
  await page.route("**/api/**", (route) => {
    const request = route.request();
    const { pathname } = new URL(request.url());
    if (request.method() !== "GET") {
      changes.push(request);
      return route.fulfill({ status: 200, json: {} });
    }
    if (pathname.startsWith("/api/status/badge/")) {
      return route.fulfill({ status: 200, contentType: "image/svg+xml", body: renderBadge({ label: "Acme status", status: "operational", uptime30d: 100 }, "status") });
    }
    const json = {
      "/api/auth/session": { authenticated: true, user: { kind: "user", name: "Ada", role } },
      "/api/settings/status-page": settings,
      "/api/announcements": { announcements: [announcement] },
      "/api/status": status,
    }[pathname];
    return route.fulfill(json ? { status: 200, json } : { status: 404, json: { error: "Not mocked" } });
  });
  return changes;
}
const fits = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth);

test("shows announcements and links the feed", async ({ page }) => {
  await mockApi(page);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/status");
  const announcements = page.getByRole("region", { name: "Announcements" });
  await expect(announcements.getByRole("heading", { name: "Payments delayed" })).toBeVisible();
  await expect(announcements).toContainText("Nothing is lost.");
  await expect(page.getByRole("status")).toContainText("An outage is reported");
  await expect(page.locator('head link[rel="alternate"][type="application/atom+xml"]')).toHaveAttribute("href", "/api/status/feed.xml");
  await expect(page.getByRole("link", { name: "Follow updates in a feed reader" })).toHaveAttribute("href", "/api/status/feed.xml");
  expect(await fits(page)).toBe(true);
  await page.screenshot({ path: test.info().outputPath("status.png"), fullPage: true });
});

test("posts, edits and ends announcements", async ({ page }) => {
  const changes = await mockApi(page);
  await page.goto("/status-page");
  const form = page.getByRole("form", { name: "Announcement" });
  await form.getByLabel("Headline").fill("Hotline is closed");
  await form.getByLabel("Message").fill("Back tomorrow");
  await form.getByLabel("Severity").selectOption("warning");
  await form.getByRole("button", { name: "Post announcement" }).click();
  await expect.poll(() => changes.length).toBe(1);
  expect(changes[0].method()).toBe("POST");
  expect(changes[0].postDataJSON()).toEqual({ name: "Hotline is closed", body: "Back tomorrow", severity: "warning", endsAt: null });
  await expect(form.getByLabel("Headline")).toHaveValue("");

  await page.getByRole("button", { name: "Edit Payments delayed" }).click();
  await form.getByLabel("Headline").fill("Payments are slow");
  await form.getByRole("button", { name: "Save announcement" }).click();
  await expect.poll(() => changes.length).toBe(2);
  expect(new URL(changes[1].url()).pathname).toBe("/api/announcements/4");
  // The untouched end keeps the seconds the field cannot show.
  expect(changes[1].postDataJSON()).toMatchObject({ name: "Payments are slow", endsAt: announcement.endsAt });

  await page.getByRole("button", { name: "End Payments delayed" }).click();
  await expect.poll(() => changes.length).toBe(3);
  expect(new URL(changes[2].url()).pathname).toBe("/api/announcements/4/end");
});

test("offers badge snippets for published sites only", async ({ page }) => {
  await mockApi(page);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/status-page");
  const badges = page.locator("section").filter({ hasText: "Show it elsewhere." });
  const target = badges.getByLabel("Badge for");
  await expect(target.locator("option")).toHaveText(["The whole page", "Store"]);
  await expect(badges.getByLabel("HTML")).toHaveValue(/badge\/overall\.svg" alt="Acme status: current status"/);
  await target.selectOption({ label: "Store" });
  await badges.getByLabel("Shows").selectOption("uptime");
  await expect(badges.getByLabel("Markdown")).toHaveValue(/^\[!\[Store: uptime, last 30 days\]\(http.*\/api\/status\/badge\/ab12ab12ab12ab12\.svg\?show=uptime\)\]\(http.*\/status\)$/);
  expect(await badges.getByRole("img", { name: "Badge preview" }).evaluate((image: HTMLImageElement) => image.decode().then(() => image.naturalHeight))).toBe(20);
  expect(await fits(page)).toBe(true);
  await page.screenshot({ path: test.info().outputPath("settings.png"), fullPage: true });
});

test("shows viewers the announcements without any controls", async ({ page }) => {
  await mockApi(page, "viewer");
  await page.goto("/status-page");
  await expect(page.getByText("Payments delayed")).toBeVisible();
  await expect(page.getByRole("form", { name: "Announcement" })).toBeHidden();
  await expect(page.getByRole("button", { name: "End Payments delayed" })).toBeHidden();
});

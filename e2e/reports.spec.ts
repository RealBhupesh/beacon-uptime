import { readFileSync } from "node:fs";
import { expect, test, type Page } from "@playwright/test";

const day = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
const base = {
  enabled: true, target: 99.9, uptime: 99.999, targetMet: true, averageMs: 184, incidents: 1, downSeconds: 1500, maintenanceSeconds: 0,
  budgetMinutes: 43.2, budgetLeftMinutes: 42.7, measuredMinutes: 43_200, daysMeasured: 30, coverage: 100, partial: false,
};
const sites = [
  { ...base, id: 5, name: "=Store" },
  { ...base, id: 6, name: "Booking service with a rather long name", target: 99.95, uptime: 98.4, targetMet: false, incidents: 2, downSeconds: 41_000, maintenanceSeconds: 5400, budgetMinutes: 6, budgetLeftMinutes: -191.8, daysMeasured: 9, coverage: 28.4, partial: true },
  { ...base, id: 7, name: "New", enabled: false, uptime: null, targetMet: null, averageMs: null, incidents: 0, downSeconds: 0, budgetMinutes: null, budgetLeftMinutes: null, daysMeasured: 0, coverage: 0, partial: true },
];

async function mockApi(page: Page, role = "admin") {
  const requested: string[] = [];
  const saved: unknown[] = [];
  await page.route("**/api/**", async (route) => {
    const url = new URL(route.request().url());
    if (route.request().method() !== "GET") {
      saved.push(route.request().postDataJSON());
      return route.fulfill({ status: 200, json: {} });
    }
    if (url.pathname === "/api/auth/session") return route.fulfill({ json: { authenticated: true, user: { kind: "user", name: "Vic", role } } });
    if (url.pathname === "/api/reports") {
      const from = url.searchParams.get("from")!;
      const to = url.searchParams.get("to")!;
      requested.push(`${from} ${to}`);
      return route.fulfill({
        json: {
          from, to, generatedAt: new Date().toISOString(), days: 30, unfinished: to === day(0), sites,
          incidents: [{ id: 1, site: "Booking service with a rather long name", openedAt: "2026-06-10T10:00:00.000Z", closedAt: null, cause: `Database ran out of connections ${"x".repeat(80)}`, downSeconds: 41_000 }],
        },
      });
    }
    if (url.pathname === "/api/sites/5") {
      return route.fulfill({
        json: {
          site: { id: 5, name: "Store", primaryUrl: "https://shop.example.com/", enabled: true, currentStatus: "healthy", certificateExpiresAt: null, certificateError: null, certificateWarningDays: 14, sandboxHostsJson: "[]", discoveryEnabled: true, regionsJson: "[]", uptimeTarget: 99.9 },
          maintenanceUntil: null, domain: null, checks: [], discoveryCandidates: [], journeys: [], warnings: [], daily: [], incidents: [], results: [],
        },
      });
    }
    return route.fulfill({ status: 404, json: { error: "Not mocked" } });
  });
  return { requested, saved };
}

test("shows a report for the chosen period and downloads it", async ({ page }) => {
  const { requested } = await mockApi(page, "viewer");
  await page.goto("/reports");
  const row = page.getByRole("row", { name: /=Store/ });
  await expect(row).toContainText("99.999%");
  await expect(row).toContainText("Met");
  await expect(page.getByRole("row", { name: /98\.400%/ })).toContainText("191.8 min over");
  await expect(page.getByRole("row", { name: /98\.400%/ })).toContainText("1 h 30 min in maintenance");
  await expect(page.getByRole("status").filter({ hasText: "Not everything was measured" })).toContainText("Booking service with a rather long name, New have gaps");
  expect(requested).toEqual([`${day(-29)} ${day(0)}`]);

  const download = page.waitForEvent("download");
  await page.getByRole("button", { name: "Download CSV" }).click();
  const file = await download;
  expect(file.suggestedFilename()).toBe(`beacon-report-${day(-29)}-to-${day(0)}.csv`);
  expect(readFileSync(await file.path(), "utf8")).toContain(`"'=Store",${day(-29)}`);

  await page.getByRole("combobox", { name: "Period" }).selectOption("last-month");
  await expect(page).toHaveURL(/period=last-month/);
  await expect.poll(() => requested.length).toBe(2);
  expect(requested[1]).toMatch(/^\d{4}-\d{2}-01 \d{4}-\d{2}-(28|29|30|31)$/);
});

test("checks a custom range before asking for it", async ({ page }) => {
  const { requested } = await mockApi(page);
  await page.goto("/reports");
  await page.getByRole("combobox", { name: "Period" }).selectOption("custom");
  await page.getByLabel("First day").fill(day(-10));
  await page.getByLabel("Last day").fill(day(-20));
  await expect(page.getByRole("alert")).toHaveText("The first day must not be after the last day.");
  await expect(page.getByRole("button", { name: "Download CSV" })).toBeDisabled();
  expect(requested).not.toContain(`${day(-10)} ${day(-20)}`);
  await page.getByLabel("Last day").fill(day(-3));
  await expect.poll(() => requested.at(-1)).toBe(`${day(-10)} ${day(-3)}`);
  await page.reload();
  await expect(page.getByLabel("First day")).toHaveValue(day(-10));
});

test("fits a phone", async ({ page }) => {
  await mockApi(page);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/reports?from=2026-13-01&to=x");
  await expect(page.getByRole("alert")).toBeVisible();
  await page.goto("/reports");
  await expect(page.getByRole("rowheader", { name: "=Store" })).toBeVisible();
  await page.getByRole("combobox", { name: "Period" }).selectOption("custom");
  await expect(page.getByLabel("First day")).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  // Rows become blocks here, but must still be announced as a table.
  await expect(page.getByRole("cell", { name: /99\.999%/ })).toBeVisible();
  await page.screenshot({ path: test.info().outputPath("phone.png"), fullPage: true });
});

test("prints only the report", async ({ page }) => {
  await mockApi(page);
  await page.goto("/reports");
  await expect(page.getByRole("row", { name: /=Store/ })).toBeVisible();
  expect(await page.title()).toBe(`Beacon report ${day(-29)} to ${day(0)}`);
  await page.screenshot({ path: test.info().outputPath("desktop.png"), fullPage: true });
  await page.setViewportSize({ width: 690, height: 976 });
  await page.emulateMedia({ media: "print" });
  await expect(page.getByRole("navigation", { name: "Workspace" })).toBeHidden();
  await expect(page.getByRole("button", { name: "Download CSV" })).toBeHidden();
  await expect(page.getByRole("columnheader", { name: "Error budget left" })).toBeVisible();
  await expect(page.getByText("How to read this")).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: test.info().outputPath("print.png"), fullPage: true });
});

test("sets the target in the site settings", async ({ page }) => {
  const { saved } = await mockApi(page);
  await page.goto("/monitors/5");
  await page.getByRole("button", { name: "Settings" }).click();
  await page.getByLabel("Uptime target").fill("99.95");
  await page.getByRole("button", { name: "Save configuration" }).click();
  await expect.poll(() => saved.length).toBe(1);
  expect(saved[0]).toMatchObject({ uptimeTarget: 99.95 });
});

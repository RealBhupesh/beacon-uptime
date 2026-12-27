import { expect, test, type Page, type Request } from "@playwright/test";

const channel = { enabled: true, lastDeliveredAt: null, lastError: null, rules: { siteIds: null, jobs: true, summary: true, quiet: null } };
const channels = [
  { ...channel, id: 1, kind: "pagerduty", name: "On call", host: "events.eu.pagerduty.com" },
  { ...channel, id: 2, kind: "telegram", name: "Family", host: "api.telegram.org" },
];

async function mockApi(page: Page): Promise<Request[]> {
  const changes: Request[] = [];
  await page.route("**/api/**", async (route) => {
    const request = route.request();
    if (request.method() !== "GET") {
      changes.push(request);
      return route.fulfill({ status: 200, json: { ok: true } });
    }
    const json = ({ "/api/auth/session": { authenticated: true }, "/api/channels": { channels } } as Record<string, unknown>)[new URL(request.url()).pathname];
    return route.fulfill(json ? { status: 200, json } : { status: 404, json: { error: "Not mocked" } });
  });
  return changes;
}

test("asks each destination only for what it needs, on a phone", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const changes = await mockApi(page);
  await page.goto("/alerts");
  const type = page.getByLabel("Type");
  const add = async (values: Record<string, string>) => {
    const count = changes.length;
    await page.getByLabel("Channel name").fill("Ops");
    for (const [label, value] of Object.entries(values)) await page.getByLabel(label).fill(value);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await page.getByRole("button", { name: "Add channel" }).click();
    await expect.poll(() => changes.length).toBe(count + 1);
    return changes[count].postDataJSON();
  };

  await type.selectOption("telegram");
  await expect(page.getByLabel("Webhook URL")).toBeHidden();
  await expect(page.getByLabel("Bot token")).toHaveAttribute("type", "password");
  await expect(page.getByLabel("Bot token")).toHaveAccessibleDescription(/BotFather/);
  expect(await add({ "Bot token": "1:x", "Chat ID": "-100" })).toEqual({ kind: "telegram", name: "Ops", secret: "1:x", chatId: "-100" });

  await type.selectOption("pagerduty");
  await page.getByLabel("Service region").selectOption("eu");
  expect(await add({ "Integration key": "key" })).toEqual({ kind: "pagerduty", name: "Ops", secret: "key", region: "eu" });

  await type.selectOption("ntfy");
  expect(await add({ "Topic URL": "https://ntfy.sh/topic" })).toEqual({ kind: "ntfy", name: "Ops", url: "https://ntfy.sh/topic" });

  // A value typed for one kind does not leak into another.
  await type.selectOption("webhook");
  await page.getByLabel("Signing secret").fill("shared");
  await type.selectOption("teams");
  expect(await add({ "Webhook URL": "https://x.api.powerplatform.com/workflows/1" })).toEqual({ kind: "teams", name: "Ops", url: "https://x.api.powerplatform.com/workflows/1" });
});

test("renames a channel without its key but needs the key to change the region", async ({ page }) => {
  const changes = await mockApi(page);
  await page.goto("/alerts");
  await page.getByRole("button", { name: "Edit On call" }).click();
  await expect(page.getByLabel("Service region")).toHaveValue("eu");
  await page.getByLabel("Channel name").fill("Night shift");
  await page.getByRole("button", { name: "Save changes" }).click();
  await expect.poll(() => changes.length).toBe(1);
  expect(changes[0].postDataJSON()).toEqual({ kind: "pagerduty", name: "Night shift" });

  await page.getByRole("button", { name: "Edit On call" }).click();
  await page.getByLabel("Service region").selectOption("us");
  await expect(page.getByLabel("Integration key")).toHaveAttribute("required", "");

  await page.getByRole("button", { name: "Rules for On call" }).click();
  await expect(page.getByRole("form", { name: "Rules for On call" }).getByLabel("Weekly summary")).toHaveCount(0);
});

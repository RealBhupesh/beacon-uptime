import { expect, test, type Page } from "@playwright/test";

const secret = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
const uri = `otpauth://totp/Beacon:owner%40uptime.example.com?secret=${secret}&issuer=Beacon`;
const recoveryCodes = Array.from({ length: 10 }, (_, index) => `abcd-efgh-ijkl-mno${"abcdefghij"[index]}`);

async function mockApi(page: Page, options: { signedIn?: boolean; role?: string; available?: boolean; members?: unknown[] } = {}) {
  const state = { signedIn: options.signedIn ?? true, enabled: false, sent: [] as Array<{ call: string; body: unknown }> };
  const role = options.role ?? "admin";
  await page.route("**/api/**", async (route) => {
    const request = route.request();
    const { pathname } = new URL(request.url());
    const body = request.postDataJSON() as { password?: string; code?: string } | null;
    if (request.method() !== "GET") state.sent.push({ call: `${request.method()} ${pathname}`, body });
    if (pathname === "/api/auth/login") {
      if (body?.code === undefined) return route.fulfill({ json: { authenticated: false, codeRequired: true } });
      if (body.code !== "123456") return route.fulfill({ status: 401, json: { error: "That code is wrong or was already used", codeRequired: true } });
      state.signedIn = true;
      return route.fulfill({ json: { authenticated: true } });
    }
    if (!state.signedIn) return route.fulfill({ status: 401, json: { error: "Unauthorized" } });
    if (pathname === "/api/auth/two-factor/setup") return route.fulfill({ json: { secret, uri } });
    if (pathname === "/api/auth/two-factor/enable") state.enabled = true;
    if (pathname === "/api/auth/two-factor/disable") state.enabled = false;
    if (request.method() !== "GET") return route.fulfill({ json: pathname.endsWith("/enable") || pathname.endsWith("/recovery-codes") ? { recoveryCodes } : {} });
    const responses: Record<string, unknown> = {
      "/api/auth/session": { authenticated: true, user: role === "admin" ? { kind: "owner", name: "Owner", role } : { kind: "user", name: "Vic", role } },
      "/api/auth/two-factor": { enabled: state.enabled, available: options.available ?? true, recoveryCodesLeft: state.enabled ? 10 : 0, readable: true },
      "/api/access/users": { users: options.members ?? [], owner: { twoFactor: state.enabled } },
      "/api/access/keys": { keys: [] },
      "/api/access/activity": { entries: [] },
    };
    const json = responses[pathname];
    return route.fulfill(json ? { json } : { status: 404, json: { error: "Not mocked" } });
  });
  return state;
}

const fitsWidth = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);

test("signs in with a password and then a code", async ({ page }) => {
  const state = await mockApi(page, { signedIn: false });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/settings");
  await page.getByLabel("Password").fill("correct horse");
  await page.keyboard.press("Enter");
  await expect(page.getByLabel("Sign-in code")).toBeFocused();
  await page.keyboard.type("999999");
  await page.keyboard.press("Enter");
  await expect(page.getByRole("alert")).toContainText("wrong or was already used");
  expect(await fitsWidth(page)).toBe(true);
  await page.getByLabel("Sign-in code").fill("123456");
  await page.keyboard.press("Enter");
  await expect(page.getByRole("heading", { name: "People and access." })).toBeVisible();
  expect(state.sent.at(-1)?.body).toEqual({ password: "correct horse", code: "123456" });
});

test("sets up two-factor sign-in on a phone-sized screen and turns it off", async ({ page }, testInfo) => {
  const state = await mockApi(page);
  const hosts = new Set<string>();
  page.on("request", (request) => hosts.add(new URL(request.url()).host));
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/settings");
  const panel = page.getByRole("region", { name: "Two-factor sign-in" });
  await panel.getByLabel("Current password").fill("correct horse");
  await panel.getByRole("button", { name: "Set up two-factor sign-in" }).click();
  const qr = panel.getByRole("img", { name: "QR code for your authenticator app" });
  await expect(qr).toBeVisible();
  await qr.screenshot({ path: testInfo.outputPath("qr.png") });
  await expect(panel.getByLabel("Key for manual entry")).toHaveValue(secret.match(/.{4}/g)!.join(" "));
  expect(await fitsWidth(page)).toBe(true);
  await panel.getByLabel("Code from the app").fill("123456");
  await panel.getByRole("button", { name: "Turn on" }).click();
  await expect(panel.getByRole("list", { name: "Recovery codes" }).getByRole("listitem")).toHaveText(recoveryCodes);
  expect(await fitsWidth(page)).toBe(true);
  await panel.getByRole("button", { name: "I have saved them" }).click();
  await expect(panel.getByText(recoveryCodes[0])).toBeHidden();
  await expect(panel.getByText("10 recovery codes left.")).toBeVisible();

  await panel.getByRole("button", { name: "Turn off", exact: true }).click();
  await panel.getByLabel("Current password").fill("correct horse");
  await panel.getByLabel("Code from the app or a recovery code").fill(recoveryCodes[0]);
  await panel.getByRole("button", { name: "Turn off two-factor sign-in" }).click();
  await expect(panel.getByRole("button", { name: "Set up two-factor sign-in" })).toBeVisible();
  expect(state.sent.map(({ call }) => call)).toEqual(["setup", "enable", "disable"].map((name) => `POST /api/auth/two-factor/${name}`));
  // The secret stays between the browser and Beacon.
  expect([...hosts]).toEqual([new URL(page.url()).host]);
});

test("offers viewers their own account security", async ({ page }) => {
  const state = await mockApi(page, { role: "viewer" });
  await page.goto("/settings");
  await expect(page.getByRole("button", { name: "Set up two-factor sign-in" })).toBeVisible();
  await page.getByRole("button", { name: "Sign out other devices" }).click();
  await expect(page.getByText("All your other devices are signed out.")).toBeVisible();
  expect(state.sent[0].call).toBe("POST /api/auth/sessions/revoke");
});

test("explains the missing key, and resets a team member after asking", async ({ page }) => {
  const member = { role: "viewer", enabled: true, lastLoginAt: null };
  const state = await mockApi(page, {
    available: false,
    members: [{ id: 3, username: "ada", name: "Ada", twoFactor: true, ...member }, { id: 4, username: "vic", name: "Vic", twoFactor: false, ...member }],
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/settings");
  await expect(page.getByText("This needs the ENCRYPTION_KEY secret")).toBeVisible();
  await expect(page.getByRole("button", { name: "Set up two-factor sign-in" })).toBeHidden();
  await expect(page.getByText("ada · never signed in · two-factor on")).toBeVisible();
  await expect(page.getByRole("button", { name: "Reset two-factor sign-in of Vic" })).toBeHidden();
  expect(await fitsWidth(page)).toBe(true);
  page.on("dialog", (dialog) => dialog.accept());
  await page.getByRole("button", { name: "Reset two-factor sign-in of Ada" }).click();
  await expect.poll(() => state.sent.map(({ call }) => call)).toEqual(["DELETE /api/access/users/3/two-factor"]);
});

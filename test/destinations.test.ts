import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { app } from "../src/worker";
import { D1Repository } from "../src/worker/db/repository";
import { InsightStore } from "../src/worker/db/insight-store";
import { targetInput, validateChannelInput, type AlertChannelKind, type AlertEvent, type ChannelTarget } from "../src/worker/domain/alert-channels";
import { createPasswordHash } from "../src/worker/domain/auth";
import { pageSubject } from "../src/worker/domain/pagerduty";
import { deliverNotifications } from "../src/worker/services/alert-delivery";
import { clip } from "../src/worker/services/channel-messages";
import { ChannelSender } from "../src/worker/services/channel-sender";
import type { Env } from "../src/worker/types";
import { createDatabase } from "./support/database";

const token = `123456789:${"AbC-dEf_".repeat(4)}xyz`;
const routingKey = "R0123456789abcdef0123456789ABCDE";
const teamsUrl = "https://default1.aa.environment.api.powerplatform.com:443/powerautomate/automations/direct/workflows/abc/triggers/manual/paths/invoke?api-version=1&sig=signature";
const topicUrl = "https://ntfy.sh/private-topic";
const inputs = {
  teams: { url: teamsUrl },
  telegram: { secret: token, chatId: "-1001234567890" },
  pagerduty: { secret: routingKey, region: "eu" },
  ntfy: { url: topicUrl, secret: "tk_access_token" },
} as const;
type NewKind = keyof typeof inputs;
const kinds = Object.keys(inputs) as NewKind[];
const targetOf = (kind: NewKind) => validateChannelInput({ kind, name: "Ops", ...inputs[kind] }).target!;

const event: AlertEvent = {
  kind: "down",
  name: "Shop *bold* [x](https://evil.example) <b> @durov",
  url: "https://shop.example/",
  message: "Expected _text_ \"@someone\"\nsecond line",
  occurredAt: "2026-06-13T10:00:00.000Z",
};

async function deliver(kind: NewKind, change: Partial<AlertEvent> = {}, respond: () => Response = () => new Response("{}"), target: ChannelTarget = targetOf(kind)) {
  const fetcher = vi.fn<(url: string, init: RequestInit) => Promise<Response>>(async () => respond());
  const result = await new ChannelSender(kind, target, fetcher).send({ event: { ...event, ...change } }, { idempotencyKey: "key-1", dedupKey: "beacon_w_site_1" });
  const calls = fetcher.mock.calls.map(([url, init]) => ({
    url, init, body: JSON.parse(String(init.body)), headers: init.headers as Record<string, string>,
  }));
  return { result, calls };
}

describe("validation", () => {
  const check = (kind: string, input: object) => () => validateChannelInput({ kind, name: "Ops", ...input });

  it.each([
    ["teams", { url: "https://acme.webhook.office.com/webhookb2/x/IncomingWebhook/y/z" }, "Workflows app"],
    ["teams", { url: "https://api.powerplatform.com.evil.example/workflows/x" }, "Workflows app"],
    ["teams", { url: teamsUrl, secret: "x" }, "signing secret"],
    ["telegram", { secret: token }, "both the bot token and the chat ID"],
    ["telegram", { chatId: "1" }, "both the bot token and the chat ID"],
    ["telegram", { secret: `${token}/../x`, chatId: "1" }, "Bot tokens look like"],
    ["telegram", { secret: token, chatId: "my chat" }, "Chat IDs are numbers"],
    ["pagerduty", { secret: "short" }, "32 letters and digits"],
    ["pagerduty", { region: "eu" }, "integration key"],
    ["ntfy", { url: "https://ntfy.sh/" }, "server and the topic"],
    ["ntfy", { url: "https://ntfy.sh/a/b" }, "server and the topic"],
    ["ntfy", { url: "http://ntfy.example/topic" }, "HTTPS"],
    ["ntfy", { url: "https://192.168.1.4/topic" }, "public host"],
    ["ntfy", { secret: "tk_x" }, "topic URL again"],
    ["ntfy", { url: topicUrl, secret: "tk_x\r\nx: y" }, "characters"],
  ])("refuses a wrong %s input: %o", (kind, input, message) => {
    expect(check(kind, input)).toThrow(message);
  });

  it("keeps what is stored when nothing is entered, and round-trips targets", () => {
    for (const kind of kinds) {
      expect(validateChannelInput({ kind, name: "Ops" }).target).toBeNull();
      const target = targetOf(kind);
      expect(validateChannelInput({ kind, name: "Ops", ...targetInput(kind, target) }).target).toEqual(target);
    }
    expect(targetOf("pagerduty").url).toBe("https://events.eu.pagerduty.com/v2/enqueue");
    expect(validateChannelInput({ kind: "telegram", name: "Ops", secret: token, chatId: -100123 }).target?.chatId).toBe("-100123");
  });
});

describe("messages", () => {
  it("sends Teams a card whose text is never read as Markdown", async () => {
    const [{ url, body }] = (await deliver("teams")).calls;
    expect(url).toBe(teamsUrl.replace(":443", ""));
    const [attachment] = body.attachments;
    expect(attachment.contentType).toBe("application/vnd.microsoft.card.adaptive");
    expect(attachment.content.body.every((block: { type: string }) => block.type === "RichTextBlock")).toBe(true);
    expect(attachment.content.body.map((block: { inlines: Array<{ text: string }> }) => block.inlines[0].text)).toEqual([
      `DOWN: ${event.name}`, "Expected _text_ \"@someone\"", "second line", event.occurredAt,
    ]);
    expect(attachment.content.actions).toEqual([{ type: "Action.OpenUrl", title: "Open site", url: event.url }]);
  });

  it("sends Telegram plain text that notifies nobody by name", async () => {
    const [{ url, body }] = (await deliver("telegram")).calls;
    expect(url).toBe(`https://api.telegram.org/bot${token}/sendMessage`);
    expect(body).toMatchObject({ chat_id: "-1001234567890", link_preview_options: { is_disabled: true } });
    expect(body).not.toHaveProperty("parse_mode");
    expect(body.text).toContain("DOWN: Shop *bold*");
    expect(body.text).not.toMatch(/@\w/);
  });

  it("publishes to the ntfy server as JSON with the token in a header", async () => {
    const [{ url, body, headers }] = (await deliver("ntfy")).calls;
    expect(url).toBe("https://ntfy.sh/");
    expect(headers.authorization).toBe("Bearer tk_access_token");
    expect(body).toMatchObject({ topic: "private-topic", title: `DOWN: ${event.name}`, priority: 5, click: event.url });
    const open = await deliver("ntfy", {}, undefined, { url: topicUrl, secret: null });
    expect(open.calls[0].headers).not.toHaveProperty("authorization");
  });

  it("stays within every service's length limit, also with emoji", async () => {
    const long = { name: "😀".repeat(1000), message: "x" + "\"漢😀\"".repeat(5000) };
    const teams = JSON.stringify((await deliver("teams", { ...long, message: "a\n".repeat(5000) })).calls[0].body);
    expect(new TextEncoder().encode(teams).length).toBeLessThan(28_000);
    expect((await deliver("telegram", long)).calls[0].body.text.length).toBeLessThanOrEqual(4096);
    const ntfy = (await deliver("ntfy", long)).calls[0];
    expect(new TextEncoder().encode(ntfy.body.message).length).toBeLessThanOrEqual(4096);
    expect(String(ntfy.init.body)).not.toMatch(/\\ud/i);
    expect((await deliver("pagerduty", long)).calls[0].body.payload.summary.length).toBeLessThanOrEqual(1024);
    expect(clip("a😀", 2)).toBe("a");
  });
});

describe("PagerDuty events", () => {
  const actions = async (kind: AlertEvent["kind"]) =>
    (await deliver("pagerduty", { kind })).calls.map(({ body }) => [body.event_action, body.payload?.severity]);

  it("opens on trouble, closes on recovery and leaves nothing behind after a test", async () => {
    expect(await actions("down")).toEqual([["trigger", "critical"]]);
    expect(await actions("reminder")).toEqual([["trigger", "critical"]]);
    expect(await actions("slow")).toEqual([["trigger", "warning"]]);
    expect(await actions("certificate")).toEqual([["trigger", "warning"]]);
    expect(await actions("recovery")).toEqual([["resolve", undefined]]);
    expect(await actions("test")).toEqual([["trigger", "info"], ["resolve", undefined]]);
    expect(await actions("summary")).toEqual([]);
    const { calls } = await deliver("pagerduty");
    expect(calls[0].body).toMatchObject({ routing_key: routingKey, dedup_key: "beacon_w_site_1", payload: { source: "shop.example" } });
  });

  it("retries closing a test incident once and says so when it stays open", async () => {
    let call = 0;
    const { result, calls } = await deliver("pagerduty", { kind: "test" }, () => new Response("{}", { status: call++ === 0 ? 202 : 500 }));
    expect(calls).toHaveLength(3);
    expect(result).toMatchObject({ ok: false, error: expect.stringContaining("resolve it in PagerDuty") });
  });

  it("names the same problem the same way across alerts", () => {
    const subject = (idempotencyKey: string, kind: AlertEvent["kind"], siteId: number | null = 4, incidentId: number | null = null) =>
      pageSubject({ idempotencyKey, kind, siteId, incidentId });
    expect(subject("site_4_incident_9_down_x", "down", 4, 9)).toBe("site_4");
    expect(subject("incident_9_reminder_x", "reminder", 4, 9)).toBe("site_4");
    expect(subject("site_4_incident_9_recovery_x", "recovery", 4, 9)).toBe("site_4");
    expect(subject("site_4_slow_x", "slow")).toBe("site_4_slow");
    expect(subject("site_4_normal_x", "recovery")).toBe("site_4_slow");
    expect(subject("site_4_certificate_x", "certificate")).toBe("site_4_certificate");
    expect(subject("heartbeat_7_missed_x_channel_2", "down", null)).toBe("job_7");
    expect(subject("heartbeat_7_recovered_x", "recovery", null)).toBe("job_7");
    expect(subject("site_4_incident_9_recovery_x", "recovery", null)).toBe("site_4");
    expect(subject("site_4_incident_9_down_x", "down", null)).toBeNull();
  });
});

describe("secrets in errors", () => {
  it.each(kinds)("never repeats what %s was configured with", async (kind) => {
    const target = targetOf(kind);
    const secrets = [target.secret, new URL(target.url).pathname.length > 12 && kind !== "pagerduty" ? new URL(target.url).pathname : null, target.chatId].filter(Boolean) as string[];
    const requestUrl = kind === "telegram" ? `https://api.telegram.org/bot${token}/sendMessage` : target.url;
    const failing = new ChannelSender(kind, target, async () => { throw new Error(`connect ${requestUrl} ${target.secret} failed`); });
    const thrown = await failing.send({ event }, { idempotencyKey: "k" });
    // Long enough that a cut at the usual length would fall into the middle of the credential.
    const echo = await deliver(kind, {}, () => new Response(`${"-".repeat(285)}${requestUrl} ${target.secret} ${target.chatId}`, { status: 400 }));
    for (const text of [JSON.stringify(thrown), JSON.stringify(echo.result)]) {
      for (const secret of secrets) expect(text).not.toContain(secret.slice(0, 12));
    }
    expect(thrown).toMatchObject({ ok: false, status: 503 });
  });

  it("shows the reason a service gives", async () => {
    const telegram = await deliver("telegram", {}, () => Response.json({ ok: false, error_code: 400, description: "Bad Request: chat not found" }, { status: 400 }));
    expect(telegram.result.error).toBe("HTTP 400: Bad Request: chat not found");
    const pagerduty = await deliver("pagerduty", {}, () => Response.json({ status: "invalid event", message: "Event object is invalid", errors: ["Invalid routing key"] }, { status: 400 }));
    expect(pagerduty.result.error).toBe("HTTP 400: Event object is invalid, Invalid routing key");
  });
});

describe("with a database", () => {
  let env: Env;
  let repository: D1Repository;
  let dispose: () => Promise<void>;
  const sent: Array<{ url: string; body: Record<string, string> }> = [];
  let status = 202;

  beforeAll(async () => {
    const created = await createDatabase();
    dispose = created.dispose;
    repository = new D1Repository(created.database);
    env = {
      ADMIN_PASSWORD_HASH: await createPasswordHash("correct horse battery staple", new Uint8Array(16).fill(9)),
      SESSION_SECRET: "a-secret-long-enough-for-test-signatures",
      ENCRYPTION_KEY: "0123456789abcdef0123456789abcdef",
      DB: created.database,
    } as unknown as Env;
  });
  afterAll(() => dispose());
  beforeEach(async () => {
    await env.DB.batch(["sites", "system_state", "alert_channels", "heartbeats", "notifications", "operational_warnings", "audit_log", "login_attempts"].map((table) => env.DB.prepare(`DELETE FROM ${table}`)));
    sent.length = 0;
    status = 202;
    vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
      sent.push({ url, body: JSON.parse(String(init.body)) });
      return new Response("{}", { status });
    }));
  });

  const send = (path: string, method = "GET", cookie = "", body?: unknown) =>
    app.request(`https://beacon.test${path}`, { method, headers: { "content-type": "application/json", cookie }, body: body === undefined ? undefined : JSON.stringify(body) }, env);
  const login = async () =>
    (await send("/api/auth/login", "POST", "", { password: "correct horse battery staple" })).headers.get("set-cookie")!.split(";")[0];
  const add = async (cookie: string, kind: NewKind) =>
    (await (await send("/api/channels", "POST", cookie, { kind, name: kind, ...inputs[kind] })).json()) as { id: number };
  const makeDue = () => env.DB.prepare("UPDATE notifications SET next_attempt_at = NULL WHERE next_attempt_at IS NOT NULL").run();
  const run = () => deliverNotifications(env, repository, new Date());
  const actions = () => sent.map(({ body }) => body.event_action);
  const outage = (siteId: number, incidentId: number, kind: "down" | "recovery", occurredAt: string) =>
    repository.enqueueIncidentNotification({ siteId, incidentId, kind, occurredAt, siteName: "Shop", siteUrl: "https://shop.example/", message: "m" });
  const openIncident = (siteId: number, at: string) =>
    repository.openSiteIncident({ siteId, openedAt: at, latestFailureAt: at, cause: "m", openingMessage: "m" });

  it("stores, renames, tests and moves every kind without revealing it", async () => {
    const cookie = await login();
    for (const kind of kinds) {
      expect((await send("/api/channels", "POST", cookie, { kind, name: kind })).status).toBe(400);
      const { id } = await add(cookie, kind);
      expect((await send(`/api/channels/${id}`, "PUT", cookie, { name: `${kind} renamed` })).status).toBe(200);
      expect((await send(`/api/channels/${id}/test`, "POST", cookie)).status).toBe(200);
      const target = targetOf(kind);
      expect(sent.at(-1)!.url).toBe(kind === "ntfy" ? "https://ntfy.sh/" : kind === "telegram" ? `${target.url}bot${token}/sendMessage` : target.url);
    }
    const hidden = new RegExp([token, routingKey, "private-topic", "tk_access_token", "sig=signature", "1001234567890"].join("|"));
    expect(await (await send("/api/channels", "GET", cookie)).text()).not.toMatch(hidden);
    expect(JSON.stringify(await env.DB.prepare("SELECT * FROM alert_channels").all())).not.toMatch(hidden);

    const passphrase = "a passphrase for moving";
    const file = await (await send("/api/export", "POST", cookie, { passphrase })).text();
    expect(file).not.toMatch(hidden);
    const before = await repository.listAlertChannels();
    await env.DB.prepare("DELETE FROM alert_channels").run();
    const report = (await (await send("/api/import", "POST", cookie, { backup: JSON.parse(file), passphrase })).json()) as { created: { channels: number }; notes: string[] };
    expect(report).toMatchObject({ created: { channels: 4 }, notes: [] });
    const after = await repository.listAlertChannels();
    expect(after.map(({ kind, name, host }) => ({ kind, name, host }))).toEqual(before.map(({ kind, name, host }) => ({ kind, name, host })));
    sent.length = 0;
    expect((await send(`/api/channels/${after[1].id}/test`, "POST", cookie)).status).toBe(200);
    expect(sent[0]).toMatchObject({ url: `https://api.telegram.org/bot${token}/sendMessage`, body: { chat_id: "-1001234567890" } });
  });

  it("keeps a Telegram token out of stored errors", async () => {
    const cookie = await login();
    const { id } = await add(cookie, "telegram");
    vi.stubGlobal("fetch", vi.fn(async (url: string) => { throw new Error(`Network connection lost: ${url}`); }));
    const response = await send(`/api/channels/${id}/test`, "POST", cookie);
    expect(response.status).toBe(502);
    expect(await response.text()).not.toContain(token.slice(0, 14));
    const row = await repository.getAlertChannel(id);
    expect(row?.lastError).toContain("Network connection lost");
    expect(row?.lastError).not.toContain(token.slice(0, 14));
  });

  it("closes the PagerDuty incident it opened, with one key for the outage, and never sends the summary", async () => {
    const cookie = await login();
    await add(cookie, "pagerduty");
    const site = await repository.createSite({ name: "Shop", primaryUrl: "https://shop.example/" });
    const incident = await openIncident(site.id, "2026-06-13T10:00:00.000Z");
    await outage(site.id, incident.id, "down", "2026-06-13T10:00:00.000Z");
    await run();
    await new InsightStore(env.DB).remind({ id: incident.id, siteId: site.id }, "2026-06-13T11:00:00.000Z", { ...event, kind: "reminder", occurredAt: "2026-06-13T11:00:00.000Z" });
    await new InsightStore(env.DB).sendSummary("2026-06-13T12:00:00.000Z", { ...event, kind: "summary", url: null });
    await run();
    await outage(site.id, incident.id, "recovery", "2026-06-13T13:00:00.000Z");
    await run();
    expect(actions()).toEqual(["trigger", "trigger", "resolve"]);
    const keys = new Set(sent.map(({ body }) => body.dedup_key));
    expect(keys.size).toBe(1);
    expect([...keys][0]).toMatch(new RegExp(`^beacon_[0-9a-f-]{36}_site_${site.id}$`));
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM notifications WHERE kind = 'summary' AND channel_id IS NOT NULL").first("n")).toBe(0);
  });

  it("does not open an incident after the outage it belongs to is over", async () => {
    const cookie = await login();
    await add(cookie, "pagerduty");
    const site = await repository.createSite({ name: "Shop", primaryUrl: "https://shop.example/" });
    const incident = await openIncident(site.id, "2026-06-13T10:00:00.000Z");
    await outage(site.id, incident.id, "down", "2026-06-13T10:00:00.000Z");
    status = 503;
    await run();
    status = 202;
    // The recovery is due at once while the failed announcement still waits for its retry.
    await outage(site.id, incident.id, "recovery", "2026-06-13T10:01:00.000Z");
    await run();
    await makeDue();
    await run();
    expect(actions()).toEqual(["trigger", "resolve"]);
    // The reverse: a late recovery must not close the incident of the next outage.
    sent.length = 0;
    await outage(site.id, incident.id, "recovery", "2026-06-13T10:02:00.000Z");
    await outage(site.id, incident.id, "down", "2026-06-13T10:03:00.000Z");
    await run();
    expect(actions()).toEqual(["trigger"]);
  });

  it("matches jobs by their own key", async () => {
    const cookie = await login();
    await add(cookie, "pagerduty");
    const row = await repository.createHeartbeat({ name: "Backup", token: "t", periodSeconds: 60, graceSeconds: 60 });
    await repository.transitionHeartbeat(row, { status: "down", event: { kind: "missed", message: "m", occurredAt: "2026-06-13T10:00:00.000Z" } });
    const [down] = await repository.listEnabledHeartbeats();
    await run();
    await repository.transitionHeartbeat(down, { status: "healthy", event: { kind: "recovered", message: "m", occurredAt: "2026-06-13T10:05:00.000Z" } });
    await run();
    expect(actions()).toEqual(["trigger", "resolve"]);
    expect(sent[0].body.dedup_key).toMatch(new RegExp(`_job_${row.id}$`));
    expect(sent[1].body.dedup_key).toBe(sent[0].body.dedup_key);
  });
});

it("covers every kind the form offers", () => {
  const offered: AlertChannelKind[] = ["slack", "discord", "webhook", ...kinds];
  for (const kind of offered) expect(() => validateChannelInput({ kind, name: "Ops" })).not.toThrow();
});

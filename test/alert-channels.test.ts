import { createHmac } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { validateChannelInput, type AlertEvent } from "../src/worker/domain/alert-channels";
import { ChannelSender } from "../src/worker/services/channel-sender";

const event: AlertEvent = {
  kind: "down",
  name: "Shop <!channel>",
  url: "https://shop.example/",
  message: "Expected text \"@everyone\" & more",
  occurredAt: "2026-06-13T10:00:00.000Z",
};
const slackUrl = "https://hooks.slack.com/services/T0/B0/secret";

async function capture(kind: "slack" | "discord" | "webhook", secret: string | null = null) {
  const fetcher = vi.fn<(url: string, init: RequestInit) => Promise<Response>>(async () => new Response("ok"));
  await new ChannelSender(kind, { url: "https://target.example/x", secret }, fetcher).send({ event }, { idempotencyKey: "key-1" });
  const init = fetcher.mock.calls[0][1];
  return { init, raw: String(init.body), body: JSON.parse(String(init.body)), headers: init.headers as Record<string, string> };
}

describe("channel validation", () => {
  it("accepts real webhook addresses and refuses look-alikes and private targets", () => {
    const check = (kind: string, url: string) => () => validateChannelInput({ kind, name: "Ops", url });
    expect(check("slack", slackUrl)).not.toThrow();
    expect(check("discord", "https://discord.com/api/webhooks/123/abc-DEF_1")).not.toThrow();
    expect(check("webhook", "https://hooks.example.com/a?b=c")).not.toThrow();
    for (const [kind, url] of [
      ["slack", "https://hooks.slack.com.evil.example/services/a"],
      ["slack", "https://hooks.slack.com:8443/services/a"],
      ["discord", "https://discord.com/channels/1"],
      ["webhook", "http://hooks.example.com/"],
      ["webhook", "https://127.0.0.1/"],
      ["webhook", "https://user:pw@hooks.example.com/"],
      ["email", "https://hooks.example.com/"],
    ]) {
      expect(check(kind, url), url).toThrow();
    }
    expect(() => validateChannelInput({ kind: "webhook", name: "Ops", secret: "x" })).toThrow("webhook URL again");
  });
});

describe("channel delivery", () => {
  it("neutralizes mentions in Slack and Discord messages", async () => {
    const slack = await capture("slack");
    expect(slack.body.text).toContain("DOWN: Shop &lt;!channel&gt;");
    expect(slack.body.text).toContain("&amp; more");
    const discord = await capture("discord");
    expect(discord.body).toMatchObject({ allowed_mentions: { parse: [] }, embeds: [{ url: "https://shop.example/" }] });
  });

  it("signs generic webhooks so receivers can verify them", async () => {
    const { headers, raw, body } = await capture("webhook", "shared");
    expect(body).toMatchObject({ id: "key-1", kind: "down", name: event.name });
    const expected = createHmac("sha256", "shared").update(`${headers["x-beacon-timestamp"]}.${raw}`).digest("hex");
    expect(headers["x-beacon-signature"]).toBe(`sha256=${expected}`);
    expect((await capture("webhook")).headers).not.toHaveProperty("x-beacon-signature");
  });

  it("does not follow redirects and never reveals the address in errors", async () => {
    const send = (fetcher: () => Promise<Response>) =>
      new ChannelSender("slack", { url: slackUrl, secret: null }, fetcher).send({ event }, { idempotencyKey: "k" });
    await expect(send(async () => new Response(null, { status: 302 }))).resolves.toMatchObject({ ok: false, status: 302 });
    const failed = await send(async () => { throw new Error(`connect ${slackUrl} failed`); });
    expect(failed).toEqual({ ok: false, status: 503, error: "connect [webhook URL] failed" });
  });
});

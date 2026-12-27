import { alertSubject, type AlertChannelKind, type AlertEvent, type ChannelTarget } from "../domain/alert-channels";
import { readLimitedBody } from "../domain/http";
import { channelRequests, errorDetail, type ChannelRequest } from "./channel-messages";

const COLORS: Record<AlertEvent["kind"], number> = {
  down: 0xea2261,
  reminder: 0xea2261,
  recovery: 0x14866d,
  certificate: 0xe0a030,
  slow: 0xe0a030,
  domain: 0xe0a030,
  dns: 0xe0a030,
  summary: 0x533afd,
  test: 0x533afd,
};
const MAX_MESSAGE = 1500;

type SendResult = { ok: boolean; status: number; error?: string };

const escapeSlack = (value: string) => value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** Alert text can contain page content, so it must never be able to mention people or add markup links. */
function messageBody(kind: "slack" | "discord" | "webhook", event: AlertEvent, deliveryId: string): unknown {
  const message = event.message.slice(0, MAX_MESSAGE);
  if (kind === "slack") {
    const lines = [`*${escapeSlack(alertSubject(event))}*`, escapeSlack(message), event.url && escapeSlack(event.url), event.occurredAt];
    return { text: lines.filter(Boolean).join("\n"), unfurl_links: false };
  }
  if (kind === "discord") {
    return {
      allowed_mentions: { parse: [] },
      embeds: [
        {
          title: alertSubject(event).slice(0, 256),
          description: message,
          color: COLORS[event.kind],
          timestamp: event.occurredAt,
          ...(event.url ? { url: event.url } : {}),
        },
      ],
    };
  }
  return { id: deliveryId, ...event, message };
}

async function sign(secret: string, value: string): Promise<string> {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const signature = await crypto.subtle.sign("HMAC", key, encoder.encode(value));
  return Array.from(new Uint8Array(signature), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export class ChannelSender {
  constructor(
    private readonly kind: AlertChannelKind,
    private readonly target: ChannelTarget,
    private readonly fetcher: (input: string, init: RequestInit) => Promise<Response> = (input, init) => fetch(input, init),
  ) {}

  async send(
    payload: { event: AlertEvent },
    /** The dedup key names the problem across alerts. Only PagerDuty uses it. */
    options: { idempotencyKey: string; dedupKey?: string },
  ): Promise<SendResult> {
    const { kind, target } = this;
    if (kind === "slack" || kind === "discord" || kind === "webhook") {
      return this.post({ url: target.url, body: messageBody(kind, payload.event, options.idempotencyKey) }, options.idempotencyKey);
    }
    let result: SendResult = { ok: true, status: 204 };
    const requests = channelRequests(kind, target, payload.event, options.dedupKey ?? options.idempotencyKey);
    for (const [index, request] of requests.entries()) {
      result = await this.post(request, options.idempotencyKey);
      if (result.ok) continue;
      if (index === 0) return result;
      // A PagerDuty test has opened an incident by now. Try once more before leaving it to a person.
      result = await this.post(request, options.idempotencyKey);
      if (!result.ok) return { ...result, error: `the test incident could not be closed, so resolve it in PagerDuty (${result.error})` };
    }
    return result;
  }

  private async post(request: ChannelRequest, idempotencyKey: string): Promise<SendResult> {
    const body = JSON.stringify(request.body);
    const headers: Record<string, string> = { "content-type": "application/json", "user-agent": "Beacon-Uptime", ...request.headers };
    if (this.kind === "webhook") {
      const timestamp = String(Math.floor(Date.now() / 1000));
      headers["x-beacon-delivery"] = idempotencyKey;
      headers["x-beacon-timestamp"] = timestamp;
      if (this.target.secret) {
        headers["x-beacon-signature"] = `sha256=${await sign(this.target.secret, `${timestamp}.${body}`)}`;
      }
    }
    let response: Response;
    try {
      response = await this.fetcher(request.url, {
        method: "POST",
        // Following a redirect could hand the alert to a host that was never configured.
        redirect: "manual",
        signal: AbortSignal.timeout(10_000),
        headers,
        body,
      });
    } catch (error) {
      return { ok: false, status: 503, error: this.redact(error instanceof Error ? error.message : "Request failed") };
    }
    if (response.ok) {
      await response.body?.cancel().catch(() => undefined);
      return { ok: true, status: response.status };
    }
    // Redacted before it is shortened, or half a credential could survive at the end.
    const text = this.redact((await readLimitedBody(response, 4096).catch(() => "")).trim());
    const detail = (this.kind === "webhook" ? text : errorDetail(text)).slice(0, 300);
    return { ok: false, status: response.status, error: `HTTP ${response.status}${detail ? `: ${detail}` : ""}` };
  }

  /** Addresses, tokens and keys are credentials and must not reach logs, D1 or the dashboard. */
  private redact(message: string): string {
    const { url, secret, chatId } = this.target;
    const { pathname, search } = new URL(url);
    // Telegram's token is part of the address it is sent to, so it can appear in connection errors.
    const known: Array<[string | null | undefined, string]> = [
      [url, "[webhook URL]"],
      [secret, "[secret]"],
      [secret && encodeURIComponent(secret), "[secret]"],
      [this.kind === "pagerduty" ? null : pathname + search, "[address]"],
      [this.kind === "ntfy" ? pathname.slice(1) : null, "[topic]"],
      [chatId, "[chat]"],
    ];
    return known.reduce((text, [value, label]) => (value && value.length >= 6 ? text.split(value).join(label) : text), message);
  }
}

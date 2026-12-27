import { alertSubject, type AlertChannelKind, type AlertEvent, type ChannelTarget } from "../domain/alert-channels";
import { readLimitedBody } from "../domain/http";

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

const escapeSlack = (value: string) => value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** Alert text can contain page content, so it must never be able to mention people or add markup links. */
function messageBody(kind: AlertChannelKind, event: AlertEvent, deliveryId: string): unknown {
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
    options: { idempotencyKey: string },
  ): Promise<{ ok: boolean; status: number; error?: string }> {
    const body = JSON.stringify(messageBody(this.kind, payload.event, options.idempotencyKey));
    const headers: Record<string, string> = { "content-type": "application/json", "user-agent": "Beacon-Uptime" };
    if (this.kind === "webhook") {
      const timestamp = String(Math.floor(Date.now() / 1000));
      headers["x-beacon-delivery"] = options.idempotencyKey;
      headers["x-beacon-timestamp"] = timestamp;
      if (this.target.secret) {
        headers["x-beacon-signature"] = `sha256=${await sign(this.target.secret, `${timestamp}.${body}`)}`;
      }
    }
    let response: Response;
    try {
      response = await this.fetcher(this.target.url, {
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
    const detail = (await readLimitedBody(response, 300).catch(() => "")).trim();
    return {
      ok: false,
      status: response.status,
      error: this.redact(`HTTP ${response.status}${detail ? `: ${detail}` : ""}`),
    };
  }

  /** The address is a credential and must not reach logs, D1 or the dashboard. */
  private redact(message: string): string {
    return message.split(this.target.url).join("[webhook URL]");
  }
}

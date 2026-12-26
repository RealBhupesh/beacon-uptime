import { z } from "zod";
import { normalizePublicUrl } from "./targets";

export type AlertChannelKind = "slack" | "discord" | "webhook";

/** What happened, independent of how a destination formats it. */
export interface AlertEvent {
  kind: "down" | "recovery" | "certificate" | "reminder" | "slow" | "domain" | "dns" | "summary" | "test";
  name: string;
  url: string | null;
  message: string;
  occurredAt: string;
}

const LABELS: Record<AlertEvent["kind"], string> = {
  down: "DOWN",
  recovery: "RECOVERED",
  certificate: "TLS EXPIRY",
  reminder: "STILL DOWN",
  slow: "SLOW",
  domain: "DOMAIN EXPIRY",
  dns: "DNS CHANGED",
  summary: "WEEKLY SUMMARY",
  test: "TEST",
};

export function alertSubject(event: AlertEvent): string {
  return `${LABELS[event.kind]}: ${event.name}`;
}

export function alertText(event: AlertEvent): string {
  return `${event.name}\n${event.url ? `${event.url}\n` : ""}\n${event.message}\n\n${event.occurredAt}`;
}

const channelSchema = z.object({
  kind: z.enum(["slack", "discord", "webhook"], "Choose Slack, Discord or a webhook"),
  name: z.string().trim().min(1, "Channel name is required").max(80, "Channel name must be at most 80 characters"),
  /** Omitted when editing a channel without replacing its stored address. */
  url: z.string().trim().min(1).max(2048).optional(),
  secret: z.string().max(256).optional(),
});

export interface ChannelTarget {
  url: string;
  secret: string | null;
}

function channelUrl(kind: AlertChannelKind, value: string): string {
  if (!URL.canParse(value)) throw new Error("Enter a valid webhook URL");
  const url = new URL(value);
  if (url.protocol !== "https:") throw new Error("Webhook URLs must use HTTPS");
  if (url.username || url.password) throw new Error("Webhook URLs must not contain a username or password");
  if (kind === "slack" && !(url.host === "hooks.slack.com" && url.pathname.startsWith("/services/"))) {
    throw new Error("Slack URLs start with https://hooks.slack.com/services/");
  }
  if (
    kind === "discord" &&
    !(
      /^(?:(?:ptb|canary)\.)?discord(?:app)?\.com$/.test(url.host) &&
      /^\/api\/(?:v\d+\/)?webhooks\/\d+\/[\w-]+\/?$/.test(url.pathname)
    )
  ) {
    throw new Error("Discord URLs look like https://discord.com/api/webhooks/<id>/<token>");
  }
  return normalizePublicUrl(value);
}

export function validateChannelInput(raw: unknown): {
  kind: AlertChannelKind;
  name: string;
  target: ChannelTarget | null;
} {
  const parsed = channelSchema.safeParse(raw);
  if (!parsed.success) throw new Error(parsed.error.issues[0].message);
  const { kind, name, url, secret } = parsed.data;
  if (secret && kind !== "webhook") throw new Error("Only webhooks support a signing secret");
  if (secret && !url) throw new Error("Enter the webhook URL again to change its signing secret");
  return { kind, name, target: url ? { url: channelUrl(kind, url), secret: secret || null } : null };
}

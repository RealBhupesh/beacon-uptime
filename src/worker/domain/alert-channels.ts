import { z } from "zod";
import { normalizePublicUrl } from "./targets";

export const ALERT_CHANNEL_KINDS = ["slack", "discord", "teams", "telegram", "pagerduty", "ntfy", "webhook"] as const;
export type AlertChannelKind = (typeof ALERT_CHANNEL_KINDS)[number];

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
  kind: z.enum(ALERT_CHANNEL_KINDS, "Choose one of the listed channel types"),
  name: z.string().trim().min(1, "Channel name is required").max(80, "Channel name must be at most 80 characters"),
  /** Omitted when editing a channel without replacing its stored address. */
  url: z.string().trim().min(1).max(2048).optional(),
  /** Webhook signing secret, Telegram bot token, PagerDuty integration key or ntfy access token. */
  secret: z.string().max(256).optional(),
  chatId: z.union([z.string(), z.number().int()], "Enter a valid chat ID").transform(String).optional(),
  region: z.enum(["us", "eu"], "Choose the US or EU service region").optional(),
});

export interface ChannelTarget {
  url: string;
  secret: string | null;
  /** Telegram only. */
  chatId?: string;
}

const TELEGRAM_URL = "https://api.telegram.org/";
const PAGERDUTY_URLS = { us: "https://events.pagerduty.com/v2/enqueue", eu: "https://events.eu.pagerduty.com/v2/enqueue" };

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
  if (kind === "teams") {
    if (/(?:^|\.)(?:webhook\.office|outlook\.office(?:365)?)\.com$/.test(url.hostname)) {
      throw new Error("Microsoft retired this kind of address. Create a webhook with the Workflows app in Teams and use its URL");
    }
    if (!(/\.(?:api\.powerplatform|logic\.azure)\.com$/.test(url.host) && url.pathname.includes("/workflows/"))) {
      throw new Error("Teams URLs come from the Workflows app and contain api.powerplatform.com");
    }
  }
  if (kind === "ntfy") {
    if (!/^\/[\w-]{1,64}\/?$/.test(url.pathname) || url.search) {
      throw new Error("ntfy URLs are the server and the topic, like https://ntfy.sh/my-topic");
    }
    url.pathname = url.pathname.replace(/\/$/, "");
    return normalizePublicUrl(url.toString());
  }
  return normalizePublicUrl(value);
}

/** Services addressed by a key or token instead of, or next to, a webhook URL. null keeps what is stored. */
function serviceTarget(kind: "telegram" | "pagerduty" | "ntfy", input: z.output<typeof channelSchema>): ChannelTarget | null {
  const secret = input.secret?.trim() || null;
  if (kind === "telegram") {
    const chatId = input.chatId?.trim();
    if (!secret && !chatId) return null;
    if (!secret || !chatId) throw new Error("Enter both the bot token and the chat ID");
    if (!/^\d{5,20}:[\w-]{30,100}$/.test(secret)) throw new Error("Bot tokens look like 123456789:ABC... Copy the whole token from @BotFather");
    if (!/^(?:-?\d{1,20}|@[A-Za-z]\w{3,31})$/.test(chatId)) throw new Error("Chat IDs are numbers, or @name for a public channel");
    return { url: TELEGRAM_URL, secret, chatId };
  }
  if (kind === "pagerduty") {
    if (!secret && !input.region) return null;
    if (!secret) throw new Error("Enter the integration key");
    if (!/^[A-Za-z0-9]{32}$/.test(secret)) throw new Error("PagerDuty integration keys have 32 letters and digits");
    return { url: PAGERDUTY_URLS[input.region ?? "us"], secret };
  }
  if (secret && !input.url) throw new Error("Enter the topic URL again to change its access token");
  if (secret && !/^[\x21-\x7e]+$/.test(secret)) throw new Error("The access token contains characters that ntfy does not use");
  return input.url ? { url: channelUrl(kind, input.url), secret } : null;
}

/** Turns a stored target back into form input, so an imported one passes the same validation. */
export function targetInput(kind: AlertChannelKind, { url, secret, chatId }: ChannelTarget) {
  if (kind === "telegram") return { secret, chatId };
  if (kind === "pagerduty") return { secret, region: url === PAGERDUTY_URLS.eu ? "eu" : "us" };
  return { url, secret: secret ?? undefined };
}

/** What a new channel cannot do without, phrased for the person filling in the form. */
export const MISSING_TARGET: Record<AlertChannelKind, string> = {
  slack: "Enter the webhook URL",
  discord: "Enter the webhook URL",
  teams: "Enter the webhook URL",
  webhook: "Enter the webhook URL",
  telegram: "Enter the bot token and the chat ID",
  pagerduty: "Enter the integration key",
  ntfy: "Enter the topic URL",
};

export function validateChannelInput(raw: unknown): {
  kind: AlertChannelKind;
  name: string;
  target: ChannelTarget | null;
} {
  const parsed = channelSchema.safeParse(raw);
  if (!parsed.success) throw new Error(parsed.error.issues[0].message);
  const { kind, name, url, secret } = parsed.data;
  if (kind === "telegram" || kind === "pagerduty" || kind === "ntfy") return { kind, name, target: serviceTarget(kind, parsed.data) };
  if (secret && kind !== "webhook") throw new Error("Only webhooks support a signing secret");
  if (secret && !url) throw new Error("Enter the webhook URL again to change its signing secret");
  return { kind, name, target: url ? { url: channelUrl(kind, url), secret: secret || null } : null };
}

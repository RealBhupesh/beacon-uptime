import { alertSubject, type AlertEvent, type ChannelTarget } from "../domain/alert-channels";
import { pageSeverity } from "../domain/pagerduty";

export interface ChannelRequest {
  url: string;
  body: unknown;
  headers?: Record<string, string>;
}

const MAX_MESSAGE = 1500;
// ntfy turns anything above 4,096 bytes into an attachment and limits the whole JSON to twice that.
const MAX_NTFY_BYTES = 3000;

/** Cuts without leaving half an emoji behind, which strict JSON parsers refuse. */
export function clip(value: string, length: number): string {
  return value
    .slice(0, length)
    .replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, "");
}

function clipBytes(value: string, bytes: number): string {
  const encoded = new TextEncoder().encode(value);
  if (encoded.length <= bytes) return value;
  return new TextDecoder().decode(encoded.subarray(0, bytes), { stream: true });
}

const oneLine = (value: string) => value.replace(/\s+/g, " ").trim();

const TEAMS_COLORS: Partial<Record<AlertEvent["kind"], string>> = {
  down: "Attention",
  reminder: "Attention",
  recovery: "Good",
  summary: "Accent",
  test: "Accent",
};

/** Text runs, unlike text blocks, are never read as Markdown. They ignore line breaks, hence one block per line. */
function teamsBody(event: AlertEvent) {
  const line = (text: string, style: object = {}, block: object = {}) => ({
    type: "RichTextBlock",
    inlines: [{ type: "TextRun", text, ...style }],
    ...block,
  });
  const lines = clip(event.message, MAX_MESSAGE).split("\n").filter((text) => text.trim()).slice(0, 40);
  return {
    type: "message",
    attachments: [
      {
        contentType: "application/vnd.microsoft.card.adaptive",
        contentUrl: null,
        content: {
          $schema: "http://adaptivecards.io/schemas/adaptive-card.json",
          type: "AdaptiveCard",
          version: "1.2",
          body: [
            line(clip(oneLine(alertSubject(event)), 256), { size: "Large", weight: "Bolder", color: TEAMS_COLORS[event.kind] ?? "Warning" }),
            ...lines.map((text, index) => line(text, {}, index === 0 ? {} : { spacing: "None" })),
            line(event.occurredAt, { size: "Small", isSubtle: true }),
          ],
          ...(event.url ? { actions: [{ type: "Action.OpenUrl", title: "Open site", url: event.url }] } : {}),
        },
      },
    ],
  };
}

function telegramBody(target: ChannelTarget, event: AlertEvent) {
  // Sent without a parse mode, so nothing is markup. Telegram still notifies people named with @,
  // which an invisible character prevents.
  const plain = (value: string) => value.replace(/@(?=\w)/g, "@\u2060");
  const parts = [plain(clip(alertSubject(event), 256)), event.url && clip(event.url, 1000), plain(clip(event.message, MAX_MESSAGE)), event.occurredAt];
  return {
    chat_id: target.chatId,
    text: clip(parts.filter(Boolean).join("\n\n"), 4096),
    link_preview_options: { is_disabled: true },
  };
}

const NTFY_STYLE: Partial<Record<AlertEvent["kind"], { priority: number; tags: string[] }>> = {
  down: { priority: 5, tags: ["rotating_light"] },
  reminder: { priority: 4, tags: ["rotating_light"] },
  recovery: { priority: 3, tags: ["white_check_mark"] },
  summary: { priority: 2, tags: ["bar_chart"] },
  test: { priority: 3, tags: ["bell"] },
};

function ntfyRequest(target: ChannelTarget, event: AlertEvent): ChannelRequest {
  const topic = new URL(target.url);
  return {
    // Publishing as JSON goes to the server itself. Headers could not carry names in every language.
    url: `${topic.origin}/`,
    headers: target.secret ? { authorization: `Bearer ${target.secret}` } : undefined,
    body: {
      topic: topic.pathname.slice(1),
      title: clip(oneLine(alertSubject(event)), 200),
      message: `${clipBytes(clip(event.message, MAX_MESSAGE), MAX_NTFY_BYTES)}\n\n${event.occurredAt}`,
      ...(NTFY_STYLE[event.kind] ?? { priority: 3, tags: ["warning"] }),
      ...(event.url ? { click: event.url } : {}),
    },
  };
}

function pagerDutyRequests(target: ChannelTarget, event: AlertEvent, dedupKey: string): ChannelRequest[] {
  const base = { routing_key: target.secret, dedup_key: dedupKey };
  const resolve = { url: target.url, body: { ...base, event_action: "resolve" } };
  if (event.kind === "recovery") return [resolve];
  const severity = pageSeverity(event.kind);
  if (!severity) return [];
  const trigger = {
    url: target.url,
    body: {
      ...base,
      event_action: "trigger",
      client: "Beacon",
      payload: {
        summary: clip(oneLine(`${alertSubject(event)}: ${event.message}`), 1024),
        source: event.url ? new URL(event.url).host : clip(event.name, 255),
        severity,
        timestamp: event.occurredAt,
        class: event.kind,
        custom_details: { message: clip(event.message, MAX_MESSAGE) },
      },
      ...(event.url ? { links: [{ href: event.url, text: "Open site" }] } : {}),
    },
  };
  return event.kind === "test" ? [trigger, resolve] : [trigger];
}

/** The requests that deliver one alert, in order. Slack, Discord and webhooks are built by the sender. */
export function channelRequests(
  kind: "teams" | "telegram" | "ntfy" | "pagerduty",
  target: ChannelTarget,
  event: AlertEvent,
  dedupKey: string,
): ChannelRequest[] {
  if (kind === "teams") return [{ url: target.url, body: teamsBody(event) }];
  if (kind === "telegram") return [{ url: `${target.url}bot${target.secret}/sendMessage`, body: telegramBody(target, event) }];
  if (kind === "ntfy") return [ntfyRequest(target, event)];
  return pagerDutyRequests(target, event, dedupKey);
}

/** Pulls the readable part out of a provider's JSON error, or returns the text as it came. */
export function errorDetail(text: string): string {
  try {
    const { description, error, message, errors } = JSON.parse(text) as Record<string, unknown>;
    const parts = [description, error, message, ...(Array.isArray(errors) ? errors : [])];
    const readable = parts
      .map((part) => (typeof part === "object" && part ? (part as { message?: unknown }).message : part))
      .filter((part) => typeof part === "string" && part);
    return readable.length > 0 ? readable.join(", ") : text;
  } catch {
    return text;
  }
}

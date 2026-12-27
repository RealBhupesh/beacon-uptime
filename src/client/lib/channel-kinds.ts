import type { AlertChannel } from "./api";

export type ChannelKind = AlertChannel["kind"];

export interface ChannelField {
  key: "url" | "secret" | "chatId";
  label: string;
  help: string;
  placeholder?: string;
  secret?: boolean;
  optional?: boolean;
  maxLength?: number;
}

const webhookUrl = (placeholder: string, help: string): ChannelField => ({ key: "url", label: "Webhook URL", placeholder, help });

/** What each destination needs, with one sentence on where to find it. */
export const channelKinds: Record<ChannelKind, { label: string; fields: ChannelField[]; note?: string }> = {
  slack: {
    label: "Slack",
    fields: [webhookUrl("https://hooks.slack.com/services/…", "In Slack, create an app with an incoming webhook for the channel you want.")],
  },
  discord: {
    label: "Discord",
    fields: [webhookUrl("https://discord.com/api/webhooks/…", "In Discord, open the channel's settings, then Integrations and Webhooks.")],
  },
  teams: {
    label: "Microsoft Teams",
    fields: [webhookUrl("https://….api.powerplatform.com/…", "In Teams, open the channel's menu, choose Workflows, add the template that posts to a channel when a webhook request is received, and copy its URL.")],
  },
  telegram: {
    label: "Telegram",
    fields: [
      { key: "secret", label: "Bot token", secret: true, maxLength: 128, help: "In Telegram, send /newbot to @BotFather, or /token for a bot you already have." },
      { key: "chatId", label: "Chat ID", placeholder: "-1001234567890", maxLength: 64, help: "Send your bot a message or add it to the group, then look for chat and id at api.telegram.org/bot<token>/getUpdates." },
    ],
  },
  pagerduty: {
    label: "PagerDuty",
    fields: [
      { key: "secret", label: "Integration key", secret: true, maxLength: 64, help: "In PagerDuty, open the service's Integrations tab, add Events API V2 and copy its key." },
    ],
    note: "An outage opens an incident that closes when the site or job recovers. Weekly summaries are not sent here. A test opens an incident and closes it at once, so whoever is on call may be notified.",
  },
  ntfy: {
    label: "ntfy",
    fields: [
      { key: "url", label: "Topic URL", placeholder: "https://ntfy.sh/my-secret-topic", help: "Use the address of the topic you subscribed to in the ntfy app, on ntfy.sh or your own server; anyone who knows it can read your alerts." },
      { key: "secret", label: "Access token", secret: true, optional: true, maxLength: 256, help: "In the ntfy web app, open Account and create an access token if the topic is protected or ntfy.sh reports too many requests." },
    ],
  },
  webhook: {
    label: "Webhook",
    fields: [
      webhookUrl("https://example.com/beacon", "Beacon sends a JSON POST request to this address for every alert."),
      { key: "secret", label: "Signing secret", secret: true, optional: true, maxLength: 256, help: "Choose any secret and use it on your server to check that requests come from Beacon." },
    ],
  },
};

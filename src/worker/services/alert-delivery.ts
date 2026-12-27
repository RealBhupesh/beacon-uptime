import { channelWarningKind, type D1Repository } from "../db/repository";
import { SettingsStore } from "../db/settings-store";
import { alertSubject, alertText, type AlertEvent, type ChannelTarget } from "../domain/alert-channels";
import { emailConfigured } from "../domain/config";
import { decryptSecretJson, importEncryptionKey, type SecretEnvelope } from "../domain/crypto";
import { isQuiet } from "../domain/schedule";
import { parseRules } from "../domain/settings";
import type { Env } from "../types";
import { pageSubject } from "../domain/pagerduty";
import { ChannelSender } from "./channel-sender";
import { NotificationService, type AlertTransport } from "./notification-service";
import { ResendMailer } from "./resend-mailer";

type Channel = Awaited<ReturnType<D1Repository["listAlertChannels"]>>[number];
type Notification = Awaited<ReturnType<D1Repository["listDueNotifications"]>>[number];
type SendResult = Awaited<ReturnType<AlertTransport["send"]>>;

export function createMailer(env: Env): ResendMailer {
  return new ResendMailer(env.RESEND_API_KEY, env.ALERT_EMAIL, env.ALERT_FROM);
}

export function testEvent(): AlertEvent {
  return { kind: "test", name: "Beacon", url: null, message: "Alerts are working.", occurredAt: new Date().toISOString() };
}

/** Delivers to one channel and remembers the outcome, so the Alerts page can show it. */
export async function sendToChannel(
  env: Env,
  repository: D1Repository,
  channel: Channel,
  event: AlertEvent,
  idempotencyKey: string,
  dedupKey?: string,
): Promise<SendResult> {
  let result: SendResult;
  try {
    const key = await importEncryptionKey(env.ENCRYPTION_KEY ?? "");
    const target = await decryptSecretJson<ChannelTarget>(JSON.parse(channel.envelopeJson) as SecretEnvelope, key);
    result = await new ChannelSender(channel.kind, target).send({ event }, { idempotencyKey, dedupKey });
  } catch {
    result = { ok: false, status: 400, error: "its saved address or key cannot be decrypted. Check ENCRYPTION_KEY or enter it again" };
  }
  await repository.updateAlertChannel(
    channel.id,
    result.ok ? { lastDeliveredAt: new Date().toISOString(), lastError: null } : { lastError: result.error },
  );
  return result;
}

/** Sends a test message everywhere alerts would go. */
export async function sendTestAlert(env: Env, repository: D1Repository) {
  const event = testEvent();
  const idempotencyKey = `test_${crypto.randomUUID()}`;
  const channels = (await repository.listAlertChannels()).filter((channel) => channel.enabled);
  const deliveries: Array<{ name: string; result: Promise<SendResult> }> = channels.map((channel) => ({
    name: channel.name,
    result: sendToChannel(env, repository, channel, event, idempotencyKey),
  }));
  if (emailConfigured(env)) {
    deliveries.unshift({
      name: "Email",
      result: createMailer(env)
        .send({ subject: alertSubject(event), text: alertText(event) }, { idempotencyKey })
        .catch((error: unknown) => ({ ok: false, status: 503, error: String(error) })),
    });
  }
  return Promise.all(deliveries.map(async ({ name, result }) => ({ name, ...(await result) })));
}

/** Destinations are independent: a slow or broken one never delays the others. */
export async function deliverNotifications(env: Env, repository: D1Repository, checkedAt: Date): Promise<void> {
  // Retry times are computed from the real clock, not from when this run was scheduled.
  const due = await repository.listDueNotifications(new Date().toISOString());
  if (due.length === 0) return;
  const channels = (await repository.listAlertChannels()).filter((channel) => channel.enabled);

  const now = new Date();
  const emailQuiet = isQuiet((await new SettingsStore(env.DB).emailRules()).quiet, now);

  await Promise.all(
    [...new Set(due.map((notification) => notification.channelId))].map(async (channelId) => {
      const queue = due.filter((notification) => notification.channelId === channelId);
      const channel = channels.find((entry) => entry.id === channelId);
      if (channelId !== null && !channel) return;
      try {
        if (channel ? isQuiet(parseRules(channel.rulesJson).quiet, now) : emailQuiet) {
          await repository.dropOvertakenNotifications(channelId);
          return;
        }
        await deliverQueue(env, repository, channel ?? null, queue, checkedAt, channels.length > 0);
      } catch (error) {
        console.error("Alert delivery failed", { channelId, error: String(error) });
      }
    }),
  );
}

async function deliverQueue(
  env: Env,
  repository: D1Repository,
  channel: Channel | null,
  queue: Notification[],
  checkedAt: Date,
  hasChannels: boolean,
): Promise<void> {
  // Several Beacons may share one PagerDuty service, and their sites have the same ids.
  const workspace = channel?.kind === "pagerduty" ? await new SettingsStore(env.DB).workspaceId() : null;
  const dedupKeys = new Map<string, string>();
  const transport: AlertTransport = channel
    ? {
        send: (payload, { idempotencyKey }) =>
          sendToChannel(env, repository, channel, payload.event!, idempotencyKey, dedupKeys.get(idempotencyKey)),
      }
    : createMailer(env);
  const service = new NotificationService(repository, transport);
  const warningKind = channel ? channelWarningKind(channel.id) : "alert_delivery";
  for (const notification of queue) {
    if (workspace) {
      const subject = pageSubject(notification);
      if (!subject || (await repository.isOvertaken(notification, subject))) {
        await repository.updateNotification(notification.id, { status: "failed", nextAttemptAt: null, lastError: "Overtaken by a later change" });
        continue;
      }
      dedupKeys.set(notification.idempotencyKey, `beacon_${workspace}_${subject}`);
    }
    const status = await service.deliver(notification);
    // The destination is unavailable; leave the rest for the next minute instead of timing out on each.
    if (status === "retry") return;
    if (status === "sent") {
      await repository.resolveOperationalWarnings(warningKind, null, checkedAt.toISOString());
      continue;
    }
    // Email is optional once another channel carries the alert.
    if (!channel && !emailConfigured(env) && hasChannels) continue;
    await repository.createOperationalWarning(
      warningKind,
      channel
        ? `An alert was not delivered to ${channel.name}. Open Alerts to see why.`
        : `An alert was not delivered: ${
            emailConfigured(env)
              ? "the email provider rejected it. Check RESEND_API_KEY, ALERT_FROM and ALERT_EMAIL."
              : "email is not configured. Set RESEND_API_KEY, ALERT_EMAIL and ALERT_FROM."
          }`,
      null,
      checkedAt.toISOString(),
    );
  }
}

import type { AlertEvent } from "../domain/alert-channels";

export type NotificationKind = "down" | "recovery" | "certificate";

export interface NotificationPayload {
  siteId: number;
  incidentId: number | null;
  kind: NotificationKind;
  occurredAt: string;
  subject: string;
  text: string;
}

export interface NotificationRecord {
  id: number;
  siteId: number | null;
  incidentId: number | null;
  kind: NotificationKind;
  idempotencyKey: string;
  status: "pending" | "sent" | "retry" | "failed";
  payloadJson: string;
  attempts: number;
  createdAt: string;
}

export interface NotificationRepository {
  createNotification(input: {
    siteId: number;
    incidentId: number | null;
    kind: NotificationKind;
    idempotencyKey: string;
    status: "pending";
    payloadJson: string;
    attempts: number;
    createdAt: string;
  }): Promise<NotificationRecord | null>;
  updateNotification(
    id: number,
    input: {
      status: "sent" | "retry" | "failed";
      attempts: number;
      nextAttemptAt?: string | null;
      lastError?: string | null;
      sentAt?: string | null;
    },
  ): Promise<void>;
}

export interface AlertPayload {
  subject: string;
  text: string;
  /** Missing only on email alerts queued before channels existed. */
  event?: AlertEvent;
}

export interface AlertTransport {
  send(
    payload: AlertPayload,
    options: { idempotencyKey: string },
  ): Promise<{ ok: boolean; status: number; error?: string }>;
}

const MAX_ATTEMPTS = 10;

export function notificationIdempotencyKey(
  siteId: number,
  incidentId: number | null,
  kind: NotificationKind,
  occurredAt: string,
): string {
  return `site_${siteId}_incident_${incidentId ?? "none"}_${kind}_${occurredAt.replace(/[^0-9A-Za-z]/g, "")}`.slice(
    0,
    256,
  );
}

export class NotificationService {
  constructor(
    private readonly repository: NotificationRepository,
    private readonly transport: AlertTransport,
  ) {}

  async createAndDeliver(payload: NotificationPayload): Promise<void> {
    const idempotencyKey = notificationIdempotencyKey(
      payload.siteId,
      payload.incidentId,
      payload.kind,
      payload.occurredAt,
    );
    const record = await this.repository.createNotification({
      siteId: payload.siteId,
      incidentId: payload.incidentId,
      kind: payload.kind,
      idempotencyKey,
      status: "pending",
      payloadJson: JSON.stringify({ subject: payload.subject, text: payload.text }),
      attempts: 0,
      createdAt: payload.occurredAt,
    });
    if (!record) return;
    await this.deliver(record);
  }

  /** Returns the final status so callers can surface permanent failures. */
  async deliver(record: NotificationRecord): Promise<"sent" | "retry" | "failed"> {
    let response: Awaited<ReturnType<AlertTransport["send"]>>;
    try {
      const payload = JSON.parse(record.payloadJson) as AlertPayload;
      response = await this.transport.send(payload, { idempotencyKey: record.idempotencyKey });
    } catch (error) {
      response = { ok: false, status: 503, error: error instanceof Error ? error.message : "Delivery failed" };
    }
    const attempts = record.attempts + 1;
    if (response.ok) {
      await this.repository.updateNotification(record.id, {
        status: "sent",
        attempts,
        nextAttemptAt: null,
        lastError: null,
        sentAt: new Date().toISOString(),
      });
      return "sent";
    }
    const retryable = (response.status === 429 || response.status >= 500) && attempts < MAX_ATTEMPTS;
    await this.repository.updateNotification(record.id, {
      status: retryable ? "retry" : "failed",
      attempts,
      nextAttemptAt: retryable
        ? new Date(Date.now() + Math.min(60, 2 ** (attempts - 1)) * 60_000).toISOString()
        : null,
      lastError: (response.error ?? `The provider returned HTTP ${response.status}`).slice(0, 1000),
    });
    return retryable ? "retry" : "failed";
  }
}

import { describe, expect, it, vi } from "vitest";
import {
  NotificationService,
  notificationIdempotencyKey,
  type NotificationRepository,
} from "../src/worker/services/notification-service";

function repository(): NotificationRepository & {
  created: Array<Record<string, unknown>>;
  updates: Array<Record<string, unknown>>;
} {
  return {
    created: [],
    updates: [],
    async createNotification(input) {
      this.created.push(input);
      return { id: 1, ...input };
    },
    async updateNotification(_id, input) {
      this.updates.push(input);
    },
  };
}

describe("notifications", () => {
  it("builds deterministic idempotency keys", () => {
    expect(notificationIdempotencyKey(1, 9, "down", "2026-06-13T10:00:00.000Z")).toBe(
      notificationIdempotencyKey(1, 9, "down", "2026-06-13T10:00:00.000Z"),
    );
  });

  it("persists intent before delivery and sends the idempotency key", async () => {
    const repo = repository();
    const send = vi.fn().mockResolvedValue({ ok: true, status: 200 });
    const service = new NotificationService(repo, { send });
    await service.createAndDeliver({
      siteId: 1,
      incidentId: 9,
      kind: "down",
      occurredAt: "2026-06-13T10:00:00.000Z",
      subject: "Shop is down",
      text: "Home returned HTTP 503",
    });

    expect(repo.created).toHaveLength(1);
    expect(send).toHaveBeenCalledWith(
      expect.any(Object),
      expect.objectContaining({ idempotencyKey: expect.any(String) }),
    );
    expect(repo.updates.at(-1)).toMatchObject({ status: "sent" });
  });

  it("retries 429/5xx responses and permanently fails other 4xx responses", async () => {
    const retryRepo = repository();
    await new NotificationService(retryRepo, {
      send: vi.fn().mockResolvedValue({ ok: false, status: 503, error: "unavailable" }),
    }).createAndDeliver({
      siteId: 1,
      incidentId: 9,
      kind: "down",
      occurredAt: "2026-06-13T10:00:00.000Z",
      subject: "Down",
      text: "Down",
    });
    expect(retryRepo.updates.at(-1)).toMatchObject({ status: "retry" });

    const failedRepo = repository();
    await new NotificationService(failedRepo, {
      send: vi.fn().mockResolvedValue({ ok: false, status: 400, error: "bad request" }),
    }).createAndDeliver({
      siteId: 1,
      incidentId: 9,
      kind: "down",
      occurredAt: "2026-06-13T10:00:00.000Z",
      subject: "Down",
      text: "Down",
    });
    expect(failedRepo.updates.at(-1)).toMatchObject({ status: "failed" });
  });

  it("treats transport errors as retryable but eventually gives up", async () => {
    const repo = repository();
    const service = new NotificationService(repo, { send: vi.fn().mockRejectedValue(new Error("socket closed")) });
    const record = {
      id: 1, siteId: 1, incidentId: 1, kind: "down" as const, idempotencyKey: "k", status: "retry" as const,
      payloadJson: '{"subject":"s","text":"t"}', attempts: 0, createdAt: "",
    };
    await expect(service.deliver(record)).resolves.toBe("retry");
    expect(repo.updates.at(-1)).toMatchObject({ lastError: "socket closed" });
    await expect(service.deliver({ ...record, attempts: 9 })).resolves.toBe("failed");
  });
});

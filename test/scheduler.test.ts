import { describe, expect, it, vi } from "vitest";
import { MonitorScheduler, type SchedulerRepository } from "../src/worker/services/scheduler";

function repository(count: number): SchedulerRepository & {
  warnings: string[];
  cleaned: number;
} {
  return {
    warnings: [],
    cleaned: 0,
    async acquireLease() {
      return true;
    },
    async releaseLease() {},
    async listDueHttpChecks() {
      return Array.from({ length: count }, (_, index) => ({ id: index + 1 }));
    },
    async createOperationalWarning(_kind, message) {
      this.warnings.push(message);
    },
    async deleteExpiredSiteData() {
      this.cleaned += 1;
      return 0;
    },
  };
}

describe("MonitorScheduler", () => {
  it("runs the first 50 checks directly and queues overflow in shards of 50", async () => {
    const repo = repository(110);
    const runChecks = vi.fn().mockResolvedValue([]);
    const send = vi.fn().mockResolvedValue(undefined);
    const scheduler = new MonitorScheduler(repo, { runChecks }, { send });

    const result = await scheduler.runMinute(new Date("2026-06-13T10:00:00.000Z"));

    expect(runChecks).toHaveBeenCalledWith(
      expect.arrayContaining([expect.objectContaining({ id: 1 }), expect.objectContaining({ id: 50 })]),
      expect.any(Date),
    );
    expect(runChecks.mock.calls[0][0]).toHaveLength(50);
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[0][0].checkIds).toHaveLength(50);
    expect(send.mock.calls[1][0].checkIds).toHaveLength(10);
    expect(result).toMatchObject({ direct: 50, queued: 60, skipped: false });
  });

  it("raises an operational warning instead of claiming overflow succeeded when no queue exists", async () => {
    const repo = repository(60);
    const scheduler = new MonitorScheduler(repo, { runChecks: vi.fn().mockResolvedValue([]) });
    const result = await scheduler.runMinute(new Date("2026-06-13T10:00:00.000Z"));
    expect(result).toMatchObject({ direct: 50, queued: 0 });
    expect(repo.warnings[0]).toContain("10");
  });

  it("skips overlapping minute runs when the lease is held", async () => {
    const repo = repository(1);
    repo.acquireLease = vi.fn().mockResolvedValue(false);
    const runChecks = vi.fn();
    const scheduler = new MonitorScheduler(repo, { runChecks });
    await expect(scheduler.runMinute(new Date())).resolves.toMatchObject({ skipped: true });
    expect(runChecks).not.toHaveBeenCalled();
  });

  it("runs journey and retention maintenance on the hourly boundary", async () => {
    const repo = repository(0);
    const runJourneys = vi.fn().mockResolvedValue(undefined);
    const scheduler = new MonitorScheduler(repo, { runChecks: vi.fn(), runJourneys });
    await scheduler.runHourly(new Date("2026-06-13T10:00:00.000Z"));
    expect(runJourneys).toHaveBeenCalled();
    expect(repo.cleaned).toBe(1);
  });

  it("isolates stages so a failure never blocks alert delivery", async () => {
    const repo = repository(1);
    repo.recordHeartbeat = vi.fn();
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const deliverNotifications = vi.fn().mockResolvedValue(undefined);
    const failing = vi.fn().mockRejectedValue(new Error("boom"));
    const scheduler = new MonitorScheduler(repo, {
      runChecks: failing,
      runJourneys: failing,
      refreshTls: failing,
      deliverNotifications,
    });
    await expect(scheduler.runScheduled(new Date("2026-06-13T10:07:00.000Z"))).resolves.toBeUndefined();
    expect(deliverNotifications).toHaveBeenCalled();
    expect(repo.cleaned).toBe(1);
    // A pass that did not complete must not look alive to /api/health.
    expect(repo.recordHeartbeat).not.toHaveBeenCalled();
    error.mockRestore();
  });

  it("uses deterministic scheduled run keys", () => {
    expect(MonitorScheduler.runKey(7, new Date("2026-06-13T10:00:49.000Z"))).toBe(
      "check:7:2026-06-13T10:00",
    );
  });
});

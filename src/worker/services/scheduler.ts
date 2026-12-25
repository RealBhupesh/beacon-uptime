import { retentionCutoff } from "../domain/retention";

const DIRECT_LIMIT = 50;
const QUEUE_SHARD_SIZE = 50;
const LEASE_MS = 50_000;

export interface ScheduledCheck {
  id: number;
  [key: string]: unknown;
}

export interface MonitorQueueMessage {
  kind: "http-shard";
  checkIds?: number[];
  scheduledAt: string;
}

export interface SchedulerRepository {
  acquireLease(key: string, expiresAt: string): Promise<boolean>;
  releaseLease(key: string): Promise<void>;
  listDueHttpChecks(limit?: number): Promise<ScheduledCheck[]>;
  createOperationalWarning(
    kind: string,
    message: string,
    siteId?: number | null,
    occurredAt?: string,
  ): Promise<void>;
  deleteExpiredSiteData(cutoff: string, batchSize?: number): Promise<number>;
  recordHeartbeat?(at: string): Promise<void>;
}

interface SchedulerRunners {
  runChecks(checks: ScheduledCheck[], checkedAt: Date): Promise<unknown[]>;
  runJourneys?(checkedAt: Date): Promise<void>;
  evaluateHeartbeats?(): Promise<void>;
  refreshTls?(checkedAt: Date): Promise<void>;
  deliverNotifications?(checkedAt: Date): Promise<void>;
}

interface QueueProducer {
  send(message: MonitorQueueMessage): Promise<unknown>;
}

export class MonitorScheduler {
  constructor(
    private readonly repository: SchedulerRepository,
    private readonly runners: SchedulerRunners,
    private readonly queue?: QueueProducer,
  ) {}

  static runKey(checkId: number, scheduledAt: Date): string {
    return `check:${checkId}:${scheduledAt.toISOString().slice(0, 16)}`;
  }

  async runMinute(now: Date): Promise<{
    direct: number;
    queued: number;
    skipped: boolean;
  }> {
    const leaseKey = `scheduled-minute:${now.toISOString().slice(0, 16)}`;
    const expiresAt = new Date(now.getTime() + LEASE_MS).toISOString();
    if (!(await this.repository.acquireLease(leaseKey, expiresAt))) {
      return { direct: 0, queued: 0, skipped: true };
    }

    try {
      const due = await this.repository.listDueHttpChecks(110);
      const direct = due.slice(0, DIRECT_LIMIT);
      if (direct.length) await this.runners.runChecks(direct, now);

      const overflow = due.slice(DIRECT_LIMIT);
      let queued = 0;
      if (overflow.length && this.queue) {
        for (let index = 0; index < overflow.length; index += QUEUE_SHARD_SIZE) {
          const shard = overflow.slice(index, index + QUEUE_SHARD_SIZE);
          await this.queue.send({
            kind: "http-shard",
            checkIds: shard.map((check) => check.id),
            scheduledAt: now.toISOString(),
          });
          queued += shard.length;
        }
      } else if (overflow.length) {
        await this.repository.createOperationalWarning(
          "queue_unavailable",
          `${overflow.length} due checks could not be queued because MONITOR_QUEUE is not configured`,
          null,
          now.toISOString(),
        );
      }
      return { direct: direct.length, queued, skipped: false };
    } finally {
      await this.repository.releaseLease(leaseKey);
    }
  }

  /** Runs once per clock hour. The lease is kept, so a missed minute 0 is caught up later. */
  async runHourly(now: Date): Promise<void> {
    const leaseKey = `scheduled-hour:${now.toISOString().slice(0, 13)}`;
    const expiresAt = new Date(now.getTime() + 2 * 60 * 60_000).toISOString();
    if (!(await this.repository.acquireLease(leaseKey, expiresAt))) return;
    await this.step("journeys", () => this.runners.runJourneys?.(now));
    await this.step("retention", () =>
      this.repository.deleteExpiredSiteData(retentionCutoff(now).toISOString()),
    );
  }

  /** Every stage is isolated: a failing browser run must never stop alerts from being sent. */
  async runScheduled(now: Date): Promise<void> {
    await this.step("checks", async () => {
      await this.runMinute(now);
      // Only a completed pass counts as alive; /api/health reports the age of this timestamp.
      await this.repository.recordHeartbeat?.(now.toISOString());
    });
    await this.step("heartbeats", () => this.runners.evaluateHeartbeats?.());
    await this.step("notifications", () => this.runners.deliverNotifications?.(now));
    await this.step("tls", () => this.runners.refreshTls?.(now));
    await this.step("hourly", () => this.runHourly(now));
    // Hourly work can open incidents of its own.
    await this.step("notifications", () => this.runners.deliverNotifications?.(now));
  }

  private async step(name: string, task: () => Promise<unknown> | undefined): Promise<void> {
    try {
      await task();
    } catch (error) {
      console.error("Scheduled stage failed", { stage: name, error: String(error) });
    }
  }
}

import { D1Repository } from "./db/repository";
import { MaintenanceStore } from "./db/maintenance-store";
import { shouldWarnCertificate } from "./domain/certificates";
import { decryptSecretJson, importEncryptionKey, type SecretEnvelope } from "./domain/crypto";
import { evaluateHeartbeat } from "./domain/heartbeats";
import { mapPool } from "./domain/http";
import type { JourneyStep } from "./domain/journeys";
import { deliverNotifications } from "./services/alert-delivery";
import { executeDueChecks, type DueCheckRow } from "./services/check-executor";
import { detectSlowdowns, sendReminders, sendWeeklySummary, watchDomains } from "./services/insights";
import { JourneyRunner, openCloudflareJourneyPage } from "./services/journey-runner";
import { regionConfirmation } from "./services/region-probe";
import { MonitorScheduler, type MonitorQueueMessage, type ScheduledCheck } from "./services/scheduler";
import { SiteIncidentService } from "./services/site-incident-service";
import { TlsCertificateInspector } from "./services/tls-inspector";
import type { Env } from "./types";

type ScheduledDueCheck = ScheduledCheck & { row: DueCheckRow };

const outboundFetch = (input: RequestInfo | URL, init?: RequestInit) => fetch(input, init);

export async function checkOptions(env: Env, now: Date) {
  return {
    encryptionKey: env.ENCRYPTION_KEY,
    fetch: outboundFetch,
    maintenance: await new MaintenanceStore(env.DB).siteIdsAt(now),
    confirmFrom: regionConfirmation(env),
  };
}

async function runNextJourney(env: Env, repository: D1Repository, checkedAt: Date): Promise<void> {
  const [journey] = await repository.listDueJourneys(1);
  if (!journey) return;
  const [stored, detail, definition] = await Promise.all([
    repository.getJourneySecret(journey.id),
    repository.getSite(journey.siteId),
    repository.getJourney(journey.id),
  ]);
  if (!detail || !definition) return;

  let secrets: Record<string, string> = {};
  if (stored) {
    try {
      const key = await importEncryptionKey(env.ENCRYPTION_KEY ?? "");
      secrets = await decryptSecretJson(JSON.parse(stored.envelopeJson) as SecretEnvelope, key);
    } catch {
      await repository.createOperationalWarning(
        "journey_credentials",
        `"${journey.name}" is not running: its stored secrets cannot be decrypted. Check ENCRYPTION_KEY or recreate the journey.`,
        journey.siteId,
        checkedAt.toISOString(),
      );
      // Rotate past the broken journey so it cannot starve the others.
      await repository.updateJourney(journey.id, { lastRunAt: checkedAt.toISOString() });
      return;
    }
  }

  const sandboxHosts = JSON.parse(detail.sandboxHostsJson) as string[];
  const runner = new JourneyRunner(repository, {
    openPage: () => {
      if (!env.BROWSER) throw new Error("Browser binding unavailable");
      return openCloudflareJourneyPage(env.BROWSER, sandboxHosts);
    },
  });
  const result = await runner.run(
    {
      id: journey.id,
      siteId: journey.siteId,
      name: journey.name,
      sandboxHosts,
      steps: definition.steps.map((step) => JSON.parse(step.configJson) as JourneyStep),
      secrets,
    },
    {
      checkedAt,
      runKey: `journey:${journey.id}:${checkedAt.toISOString().slice(0, 13)}`,
      manual: false,
    },
  );
  if (result.state === "unknown") return;
  await repository.resolveOperationalWarnings("browser_run", journey.siteId, checkedAt.toISOString());
  if (result.state === "down" && (await new MaintenanceStore(env.DB).siteIdsAt(checkedAt)).has(detail.id)) return;
  await new SiteIncidentService(repository).applyJourney({
    siteId: detail.id,
    siteName: detail.name,
    siteUrl: detail.primaryUrl,
    journeyId: journey.id,
    journeyName: journey.name,
    checkedAt: result.checkedAt,
    state: result.state,
    message: result.message,
  });
}

async function refreshCertificates(env: Env, repository: D1Repository, checkedAt: Date): Promise<void> {
  const inspector = new TlsCertificateInspector();
  const now = checkedAt.toISOString();
  const due = await repository.listSitesDueForCertificateCheck(checkedAt);
  if (due.length === 0) return;
  const quieted = await new MaintenanceStore(env.DB).siteIdsAt(checkedAt);
  await mapPool(due, 5, async (site) => {
    let expiresAt = site.certificateExpiresAt;
    try {
      expiresAt = await inspector.inspect(site.primaryUrl);
      await repository.updateSiteCertificate(site.id, { expiresAt }, now);
    } catch (error) {
      const message = error instanceof Error ? error.message : "TLS inspection failed";
      await repository.updateSiteCertificate(site.id, { error: message }, now);
    }
    if (
      expiresAt &&
      !quieted.has(site.id) &&
      shouldWarnCertificate(expiresAt, site.certificateWarningDays, site.lastCertificateAlertAt, checkedAt)
    ) {
      await repository.enqueueCertificateNotification({
        siteId: site.id,
        siteName: site.name,
        siteUrl: site.primaryUrl,
        expiresAt,
        occurredAt: now,
      });
    }
  });
}

async function evaluateHeartbeats(repository: D1Repository): Promise<void> {
  // The real clock, because a late run must not judge a ping against an earlier minute.
  const now = new Date();
  for (const heartbeat of await repository.listEnabledHeartbeats()) {
    const change = evaluateHeartbeat(heartbeat, now);
    if (!change) continue;
    try {
      await repository.transitionHeartbeat(heartbeat, change);
    } catch (error) {
      console.error("Heartbeat update failed", { heartbeatId: heartbeat.id, error: String(error) });
    }
  }
}

export function createScheduler(env: Env, repository = new D1Repository(env.DB)): MonitorScheduler {
  return new MonitorScheduler(
    {
      acquireLease: (key, expiresAt) => repository.acquireLease(key, expiresAt),
      releaseLease: (key) => repository.releaseLease(key),
      listDueHttpChecks: async (limit, now) =>
        (await repository.listDueHttpChecks(limit, now)).map((row) => ({
          id: row.check.id,
          row,
        })) satisfies ScheduledDueCheck[],
      createOperationalWarning: (kind, message, siteId, occurredAt) =>
        repository.createOperationalWarning(kind, message, siteId, occurredAt),
      deleteExpiredSiteData: (cutoff) => repository.deleteExpiredSiteData(cutoff),
      recordHeartbeat: (at) => repository.recordHeartbeat(at),
    },
    {
      runChecks: async (checks, checkedAt) => {
        await executeDueChecks(
          repository,
          (checks as ScheduledDueCheck[]).map((check) => check.row),
          checkedAt,
          await checkOptions(env, checkedAt),
        );
        return [];
      },
      runJourneys: (checkedAt) => runNextJourney(env, repository, checkedAt),
      evaluateHeartbeats: () => evaluateHeartbeats(repository),
      insights: {
        reminders: { everyMinutes: 1, run: (now) => sendReminders(env.DB, now) },
        slowdowns: { everyMinutes: 5, run: (now) => detectSlowdowns(env.DB, now) },
        domains: { everyMinutes: 1, run: (now) => watchDomains(env.DB, now) },
        summary: { everyMinutes: 1, run: (now) => sendWeeklySummary(env.DB, now) },
      },
      refreshTls: (checkedAt) => refreshCertificates(env, repository, checkedAt),
      deliverNotifications: (checkedAt) => deliverNotifications(env, repository, checkedAt),
    },
    env.MONITOR_QUEUE,
  );
}

export async function runScheduled(env: Env, scheduledTime: number): Promise<void> {
  await createScheduler(env).runScheduled(new Date(scheduledTime));
}

export async function runQueueBatch(batch: MessageBatch<MonitorQueueMessage>, env: Env): Promise<void> {
  const repository = new D1Repository(env.DB);
  for (const message of batch.messages) {
    try {
      if (message.body.kind === "http-shard") {
        const scheduledAt = new Date(message.body.scheduledAt);
        const rows = await repository.getHttpChecksByIds(message.body.checkIds ?? []);
        await executeDueChecks(repository, rows, scheduledAt, await checkOptions(env, scheduledAt));
      }
      message.ack();
    } catch (error) {
      console.error("Queue message failed", { error: String(error) });
      message.retry();
    }
  }
}

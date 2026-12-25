import type { SiteCheckState } from "../domain/site-incidents";
import { HttpCheckRunner, type ExecutableHttpCheck, type HttpCheckResult } from "./http-check-runner";
import { hydrateScheduledCheck, type StoredHttpCheck } from "./scheduled-checks";
import { SiteIncidentService, type SiteIncidentRepository } from "./site-incident-service";

export interface DueCheckRow {
  check: StoredHttpCheck;
  site: { id: number; name: string; primaryUrl: string };
  secretEnvelope: string | null;
}

export interface CheckExecutorRepository extends SiteIncidentRepository {
  recordHttpCheckResult(result: HttpCheckResult): Promise<boolean>;
  listOpenIncidentSiteIds(): Promise<number[]>;
  settleSites(now: string): Promise<void>;
  createOperationalWarning(
    kind: string,
    message: string,
    siteId?: number | null,
    occurredAt?: string,
  ): Promise<void>;
}

/** Runs a batch of checks. A failure in one check never prevents the others from being recorded. */
export async function executeDueChecks(
  repository: CheckExecutorRepository,
  rows: DueCheckRow[],
  checkedAt: Date,
  options: {
    encryptionKey?: string;
    fetch: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
    confirmationDelayMs?: number;
  },
): Promise<void> {
  const ready: Array<{ row: DueCheckRow; check: ExecutableHttpCheck }> = [];
  for (const row of rows) {
    try {
      const check = await hydrateScheduledCheck(
        row.check,
        { getHttpCheckSecret: async () => (row.secretEnvelope ? { envelopeJson: row.secretEnvelope } : null) },
        options.encryptionKey,
      );
      ready.push({ row, check });
    } catch (error) {
      console.error("Check could not be prepared", { checkId: row.check.id, error: String(error) });
      await repository.createOperationalWarning(
        "check_credentials",
        `"${row.check.name}" is not running: its stored credentials cannot be decrypted. Check ENCRYPTION_KEY or recreate the test.`,
        row.site.id,
        checkedAt.toISOString(),
      );
    }
  }

  if (ready.length > 0) {
    const runner = new HttpCheckRunner(
      {
        recordHttpCheckResult: async (result) => {
          try {
            return await repository.recordHttpCheckResult(result);
          } catch (error) {
            // Typically the check was deleted while it was in flight.
            console.error("Result could not be recorded", { checkId: result.checkId, error: String(error) });
            return false;
          }
        },
      },
      { fetch: options.fetch },
      { confirmationDelayMs: options.confirmationDelayMs },
    );
    const results = await runner.runMany(ready.map((entry) => entry.check), checkedAt);
    const incidents = new SiteIncidentService(repository);
    const affectedSites = new Set(await repository.listOpenIncidentSiteIds());
    for (const [index, result] of results.entries()) {
      const { row } = ready[index];
      // Healthy checks on healthy sites need no incident work, which keeps D1 usage flat.
      if (result.state !== "down" && !affectedSites.has(row.site.id)) continue;
      affectedSites.add(row.site.id);
      try {
        await incidents.apply({
          siteId: row.site.id,
          siteName: row.site.name,
          siteUrl: row.site.primaryUrl,
          checkId: row.check.id,
          checkName: row.check.name,
          checkedAt: result.checkedAt,
          state: result.state as SiteCheckState,
          message: result.message,
        });
      } catch (error) {
        console.error("Incident update failed", { checkId: row.check.id, error: String(error) });
      }
    }
  }
  await repository.settleSites(checkedAt.toISOString());
}

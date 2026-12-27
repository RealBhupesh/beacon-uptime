import { and, asc, desc, eq, gt, gte, inArray, isNull, lte, ne, or, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { alertStatements, compactTime } from "./alert-queue";
import { LimitError } from "../domain/errors";
import { maintenanceEnd } from "../domain/maintenance";
import { historyStartFor, retentionCutoff } from "../domain/retention";
import type { HeartbeatTransition } from "../domain/heartbeats";
import { overtakenBy, pageSubject } from "../domain/pagerduty";
import { MaintenanceStore } from "./maintenance-store";
import {
  alertChannels,
  checkDailyStats,
  discoveryCandidates,
  discoveryRuns,
  heartbeats,
  httpCheckResults,
  httpCheckSecrets,
  httpChecks,
  incidentChecks,
  incidentJourneys,
  incidentEvents,
  journeyEvidence,
  journeyResults,
  journeySecrets,
  journeySteps,
  journeys,
  leases,
  notifications,
  operationalWarnings,
  siteDomains,
  siteIncidents,
  sites,
  systemState,
} from "./schema";

export const MAX_SITES = 10;
export const MAX_ENABLED_CHECKS = 110;
export const MAX_ALERT_CHANNELS = 5;
export const MAX_HEARTBEATS = 20;
const RECENT_RESULTS = 500;
const DUE_PER_DESTINATION = 10;
const EVIDENCE_PER_JOURNEY = 5;
const WARNING_TTL_MS = 24 * 60 * 60_000;

/** Each channel has its own delivery warning, so one recovering does not hide another. */
export const channelWarningKind = (channelId: number) => `alert_delivery_channel_${channelId}`;

function dayOffset(days: number, now = Date.now()): string {
  return new Date(now - days * 24 * 60 * 60_000).toISOString().slice(0, 10);
}

export class D1Repository {
  private readonly db;

  constructor(private readonly binding: D1Database) {
    this.db = drizzle(binding);
  }

  async acquireLease(key: string, expiresAt: string): Promise<boolean> {
    const now = new Date().toISOString();
    const result = await this.binding
      .prepare(
        `INSERT INTO leases (key, expires_at) VALUES (?1, ?2)
         ON CONFLICT(key) DO UPDATE SET expires_at = excluded.expires_at
         WHERE leases.expires_at < ?3`,
      )
      .bind(key, expiresAt, now)
      .run();
    return (result.meta.changes ?? 0) > 0;
  }

  async releaseLease(key: string): Promise<void> {
    await this.db.delete(leases).where(eq(leases.key, key));
  }

  async recordHeartbeat(at: string): Promise<void> {
    await this.db
      .insert(systemState)
      .values({ key: "scheduler_heartbeat", value: at })
      .onConflictDoUpdate({ target: systemState.key, set: { value: at } });
  }

  async getHeartbeat(): Promise<string | null> {
    const row = await this.db
      .select()
      .from(systemState)
      .where(eq(systemState.key, "scheduler_heartbeat"))
      .get();
    return row?.value ?? null;
  }

  /** Atomically counts an attempt; returns seconds to wait when the client is over the limit. */
  async consumeLoginAttempt(
    client: string,
    options: { limit: number; windowMs: number; now?: Date },
  ): Promise<number> {
    const now = options.now ?? new Date();
    const windowFloor = new Date(now.getTime() - options.windowMs).toISOString();
    const row = await this.binding
      .prepare(
        `INSERT INTO login_attempts (client, attempts, window_started_at) VALUES (?1, 1, ?2)
         ON CONFLICT(client) DO UPDATE SET
           attempts = CASE WHEN window_started_at <= ?3 THEN 1 ELSE attempts + 1 END,
           window_started_at = CASE WHEN window_started_at <= ?3 THEN ?2 ELSE window_started_at END
         RETURNING attempts, window_started_at`,
      )
      .bind(client, now.toISOString(), windowFloor)
      .first<{ attempts: number; window_started_at: string }>();
    if (!row || row.attempts <= options.limit) return 0;
    const resetsAt = new Date(row.window_started_at).getTime() + options.windowMs;
    return Math.max(1, Math.ceil((resetsAt - now.getTime()) / 1000));
  }

  async clearLoginAttempts(client: string): Promise<void> {
    await this.binding.prepare("DELETE FROM login_attempts WHERE client = ?1").bind(client).run();
  }

  async listSites() {
    const [siteRows, latencyRows] = await this.binding.batch<Record<string, unknown>>([
      this.binding
        .prepare(
          `SELECT s.*, hc.check_count, hc.last_checked_at, hc.average_latency_ms, stats.uptime30d
           FROM sites s
           LEFT JOIN (
             SELECT site_id, SUM(enabled) AS check_count, MAX(last_checked_at) AS last_checked_at,
               CAST(ROUND(AVG(CASE WHEN enabled = 1 AND current_status IN ('healthy', 'degraded') THEN last_latency_ms END)) AS INTEGER) AS average_latency_ms
             FROM http_checks GROUP BY site_id
           ) hc ON hc.site_id = s.id
           LEFT JOIN (
             SELECT c.site_id, 100.0 * SUM(d.up) / NULLIF(SUM(d.total), 0) AS uptime30d
             FROM check_daily_stats d JOIN http_checks c ON c.id = d.check_id
             WHERE d.day > ?1 GROUP BY c.site_id
           ) stats ON stats.site_id = s.id
           ORDER BY CASE s.current_status WHEN 'down' THEN 0 WHEN 'degraded' THEN 1 WHEN 'unknown' THEN 2 ELSE 3 END, s.name`,
        )
        .bind(dayOffset(30)),
      this.binding.prepare(
        `SELECT c.site_id, r.latency_ms, r.checked_at
         FROM http_checks c
         JOIN http_check_results r ON r.id IN (
           SELECT id FROM http_check_results
           WHERE check_id = c.id AND manual = 0 ORDER BY checked_at DESC LIMIT 30
         )
         WHERE c.kind = 'primary' ORDER BY r.checked_at`,
      ),
    ]);
    return siteRows.results.map((site) => ({
      ...site,
      recent_latency: latencyRows.results
        .filter((row) => row.site_id === site.id)
        .map((row) => Number(row.latency_ms)),
    }));
  }

  async getSite(id: number) {
    return this.db.select().from(sites).where(eq(sites.id, id)).get();
  }

  async getSiteDetail(id: number) {
    const site = await this.db.select().from(sites).where(eq(sites.id, id)).get();
    if (!site) return null;
    // Older incidents are kept for reports only and no longer have their timeline.
    const since = retentionCutoff().toISOString();
    const [checkRows, secretRows, candidateRows, journeyRows, incidentRows, incidentJourneyRows, warningRows, eventRows, noteRows, domain, windows] = await Promise.all([
      this.db.select().from(httpChecks).where(eq(httpChecks.siteId, id)).orderBy(asc(httpChecks.id)),
      this.db
        .select({ checkId: httpCheckSecrets.checkId })
        .from(httpCheckSecrets)
        .innerJoin(httpChecks, eq(httpChecks.id, httpCheckSecrets.checkId))
        .where(eq(httpChecks.siteId, id)),
      this.db
        .select()
        .from(discoveryCandidates)
        .where(eq(discoveryCandidates.siteId, id))
        .orderBy(desc(discoveryCandidates.confidence)),
      this.listJourneys(id),
      this.binding
        .prepare(
          `SELECT i.*,
            COALESCE(json_group_array(json_object(
              'checkId', ic.check_id,
              'name', hc.name,
              'firstFailedAt', ic.first_failed_at,
              'lastFailedAt', ic.last_failed_at,
              'recoveredAt', ic.recovered_at
            )) FILTER (WHERE ic.check_id IS NOT NULL), '[]') AS affected_checks
           FROM site_incidents i
           LEFT JOIN incident_checks ic ON ic.incident_id = i.id
           LEFT JOIN http_checks hc ON hc.id = ic.check_id
           WHERE i.site_id = ?1 AND (i.closed_at IS NULL OR i.closed_at >= ?2)
           GROUP BY i.id
           ORDER BY i.opened_at DESC
           LIMIT 100`,
        )
        .bind(id, since)
        .all(),
      this.binding
        .prepare(
          `SELECT ij.incident_id, ij.journey_id, j.name,
            ij.first_failed_at, ij.last_failed_at, ij.recovered_at
           FROM incident_journeys ij
           JOIN journeys j ON j.id = ij.journey_id
           JOIN site_incidents i ON i.id = ij.incident_id
           WHERE i.site_id = ?1 AND (i.closed_at IS NULL OR i.closed_at >= ?2)`,
        )
        .bind(id, since)
        .all(),
      this.db
        .select()
        .from(operationalWarnings)
        .where(
          and(
            eq(operationalWarnings.siteId, id),
            isNull(operationalWarnings.resolvedAt),
            gte(operationalWarnings.occurredAt, new Date(Date.now() - WARNING_TTL_MS).toISOString()),
          ),
        )
        .orderBy(desc(operationalWarnings.occurredAt)),
      this.binding
        .prepare(
          `SELECT e.incident_id, e.kind, e.occurred_at, e.message, c.name
           FROM incident_events e JOIN site_incidents i ON i.id = e.incident_id
           LEFT JOIN http_checks c ON c.id = e.check_id
           WHERE i.site_id = ?1 AND (i.closed_at IS NULL OR i.closed_at >= ?2) ORDER BY e.id DESC LIMIT 1000`,
        )
        .bind(id, since)
        .all(),
      this.binding
        .prepare(
          `SELECT n.id, n.incident_id, n.author, n.body, n.public, n.created_at
           FROM incident_notes n JOIN site_incidents i ON i.id = n.incident_id
           WHERE i.site_id = ?1 AND (i.closed_at IS NULL OR i.closed_at >= ?2) ORDER BY n.id`,
        )
        .bind(id, since)
        .all(),
      this.db.select().from(siteDomains).where(eq(siteDomains.siteId, id)).get(),
      new MaintenanceStore(this.binding).list(),
    ]);
    // One bounded index range per check keeps this cheap no matter how much history is retained.
    const perCheck = Math.max(50, Math.ceil(RECENT_RESULTS / Math.max(1, checkRows.length)));
    const [dailyRows, ...resultRows] = await this.binding.batch<Record<string, unknown>>([
      this.binding
        .prepare(
          `SELECT d.day, SUM(d.total) AS total, SUM(d.up) AS up
           FROM check_daily_stats d JOIN http_checks c ON c.id = d.check_id
           WHERE c.site_id = ?1 AND d.day > ?2 GROUP BY d.day ORDER BY d.day`,
        )
        .bind(id, dayOffset(30)),
      ...checkRows.map((check) =>
        this.binding
          .prepare(
            `SELECT id, check_id, checked_at, manual, maintenance, state, reason, message, status_code, latency_ms
             FROM http_check_results WHERE check_id = ?1 ORDER BY checked_at DESC LIMIT ?2`,
          )
          .bind(check.id, perCheck),
      ),
    ]);
    const results = resultRows
      .flatMap((rows, index) =>
        rows.results.map((row): Record<string, unknown> => ({
          ...row,
          check_name: checkRows[index].name,
          check_kind: checkRows[index].kind,
        })),
      )
      .sort((left, right) => String(right.checked_at).localeCompare(String(left.checked_at)));
    return {
      site,
      checks: checkRows.map((check) => ({
        ...check,
        credentialsConfigured: secretRows.some((secret) => secret.checkId === check.id),
      })),
      discoveryCandidates: candidateRows,
      journeys: journeyRows,
      incidents: incidentRows.results.map((incident) => ({
        ...incident,
        affected_journeys: incidentJourneyRows.results.filter(
          (journey) => journey.incident_id === incident.id,
        ),
        events: eventRows.results.filter((event) => event.incident_id === incident.id).reverse(),
        notes: noteRows.results.filter((note) => note.incident_id === incident.id),
      })),
      warnings: warningRows,
      domain: domain ?? null,
      maintenanceUntil: maintenanceEnd(windows, id, new Date())?.toISOString() ?? null,
      daily: dailyRows.results,
      results,
    };
  }

  /** The stored proof of one failed or manual run, already stripped of credentials. */
  async getCheckResult(siteId: number, resultId: number) {
    return this.db
      .select({
        id: httpCheckResults.id,
        checkName: httpChecks.name,
        url: httpChecks.url,
        method: httpChecks.method,
        checkedAt: httpCheckResults.checkedAt,
        state: httpCheckResults.state,
        message: httpCheckResults.message,
        statusCode: httpCheckResults.statusCode,
        latencyMs: httpCheckResults.latencyMs,
        assertionsJson: httpCheckResults.assertionsJson,
        excerpt: httpCheckResults.excerpt,
      })
      .from(httpCheckResults)
      .innerJoin(httpChecks, eq(httpChecks.id, httpCheckResults.checkId))
      .where(and(eq(httpCheckResults.id, resultId), eq(httpChecks.siteId, siteId)))
      .get();
  }

  async createSite(input: {
    name: string;
    primaryUrl: string;
    certificateWarningDays?: number;
    sandboxHosts?: string[];
    discoveryEnabled?: boolean;
    slowFactor?: number;
    domainMonitoring?: boolean;
    dnsAddresses?: boolean;
    regions?: string[];
    labels?: string[];
    checkIntervalMinutes?: number;
    uptimeTarget?: number;
  }) {
    const now = new Date().toISOString();
    const existing = await this.db.select({ count: sql<number>`count(*)` }).from(sites).get();
    if ((existing?.count ?? 0) >= MAX_SITES) throw new LimitError("Site limit reached");
    const inserted = await this.db
      .insert(sites)
      .values({
        name: input.name,
        primaryUrl: input.primaryUrl,
        certificateWarningDays: input.certificateWarningDays ?? 14,
        sandboxHostsJson: JSON.stringify(input.sandboxHosts ?? []),
        discoveryEnabled: input.discoveryEnabled ?? true,
        slowFactor: input.slowFactor,
        domainMonitoring: input.domainMonitoring,
        dnsAddresses: input.dnsAddresses,
        regionsJson: input.regions && JSON.stringify(input.regions),
        labelsJson: input.labels && JSON.stringify(input.labels),
        checkIntervalMinutes: input.checkIntervalMinutes,
        uptimeTarget: input.uptimeTarget,
        createdAt: now,
        updatedAt: now,
      })
      .returning();
    const site = inserted[0];
    await this.db.insert(httpChecks).values({
      siteId: site.id,
      kind: "primary",
      name: input.name,
      url: input.primaryUrl,
      method: "GET",
      assertionsJson: JSON.stringify([{ type: "status", min: 200, max: 399, critical: true }]),
      createdAt: now,
      updatedAt: now,
    });
    return site;
  }

  async updateSite(id: number, input: Partial<typeof sites.$inferInsert>) {
    const previous = await this.db.select().from(sites).where(eq(sites.id, id)).get();
    if (!previous) return undefined;
    if (input.primaryUrl !== undefined && input.primaryUrl !== previous.primaryUrl) {
      // The new address has its own certificate; forget everything known about the old one.
      input = {
        ...input,
        certificateExpiresAt: null,
        lastCertificateCheckAt: null,
        lastCertificateAlertAt: null,
        certificateError: null,
        slowSince: null,
      };
      await this.db.delete(siteDomains).where(eq(siteDomains.siteId, id));
    }
    if (input.primaryUrl !== undefined || input.name !== undefined) {
      await this.db
        .update(httpChecks)
        .set({ url: input.primaryUrl, name: input.name, updatedAt: new Date().toISOString() })
        .where(and(eq(httpChecks.siteId, id), eq(httpChecks.kind, "primary")));
    }
    if (input.enabled && !previous.enabled) {
      // A check changed since its last run is due at once, see listDueHttpChecks.
      await this.db.update(httpChecks).set({ updatedAt: new Date().toISOString() }).where(eq(httpChecks.siteId, id));
    }
    const rows = await this.db
      .update(sites)
      .set({ ...input, updatedAt: new Date().toISOString() })
      .where(eq(sites.id, id))
      .returning();
    return rows[0];
  }

  /** Pauses or resumes all of the sites, or none if one is missing. Returns those that changed. */
  async setSitesEnabled(ids: number[], enabled: boolean): Promise<{ id: number; name: string }[] | null> {
    const now = new Date().toISOString();
    const list = JSON.stringify([...new Set(ids)]);
    const chosen = "SELECT value FROM json_each(?1)";
    const allExist = `(SELECT COUNT(*) FROM sites WHERE id IN (${chosen})) = json_array_length(?1)`;
    const [present, , changed] = await this.binding.batch<Record<string, unknown>>([
      this.binding.prepare(`SELECT ${allExist} AS present`).bind(list),
      this.binding
        .prepare(
          `UPDATE http_checks SET updated_at = ?2 WHERE ?3 = 1 AND ${allExist}
             AND site_id IN (SELECT id FROM sites WHERE enabled = 0 AND id IN (${chosen}))`,
        )
        .bind(list, now, enabled ? 1 : 0),
      this.binding
        .prepare(`UPDATE sites SET enabled = ?3, updated_at = ?2 WHERE enabled <> ?3 AND id IN (${chosen}) AND ${allExist} RETURNING id, name`)
        .bind(list, now, enabled ? 1 : 0),
    ]);
    return present.results[0].present ? (changed.results as { id: number; name: string }[]) : null;
  }

  async deleteSite(id: number): Promise<void> {
    await this.db.delete(sites).where(eq(sites.id, id));
  }

  private dueChecks() {
    return this.db
      .select({
        check: httpChecks,
        site: { id: sites.id, name: sites.name, primaryUrl: sites.primaryUrl, regionsJson: sites.regionsJson },
        secretEnvelope: httpCheckSecrets.envelopeJson,
      })
      .from(httpChecks)
      .innerJoin(sites, eq(httpChecks.siteId, sites.id))
      .leftJoin(httpCheckSecrets, eq(httpCheckSecrets.checkId, httpChecks.id));
  }

  /**
   * Each check has fixed minutes on the clock, shifted by its id so that checks do not all fall on
   * the same one. It is due when it has not run since the latest of those minutes, so a late or
   * skipped cron run delays a check by that much and never by a whole interval. Whatever is failing,
   * or was edited or resumed since its last run, is due every minute.
   */
  async listDueHttpChecks(limit = MAX_ENABLED_CHECKS, now = new Date()) {
    const minute = Math.floor(now.getTime() / 60_000);
    return this.dueChecks()
      .where(
        and(
          eq(httpChecks.enabled, true),
          eq(sites.enabled, true),
          or(
            eq(sites.checkIntervalMinutes, 1),
            eq(sites.currentStatus, "down"),
            eq(httpChecks.currentStatus, "down"),
            isNull(httpChecks.lastCheckedAt),
            sql`${httpChecks.lastCheckedAt} < ${httpChecks.updatedAt}`,
            sql`CAST(strftime('%s', ${httpChecks.lastCheckedAt}) AS INTEGER) / 60
              < ${minute} - (${minute} + ${httpChecks.id}) % ${sites.checkIntervalMinutes}`,
          ),
        ),
      )
      .orderBy(asc(httpChecks.lastCheckedAt), asc(httpChecks.id))
      .limit(limit);
  }

  async getHttpCheck(id: number) {
    return this.db.select().from(httpChecks).where(eq(httpChecks.id, id)).get();
  }

  async getHttpChecksByIds(ids: number[]) {
    if (ids.length === 0) return [];
    // Re-checks the enabled flags: a check may be paused while its shard is still queued.
    return this.dueChecks().where(
      and(inArray(httpChecks.id, ids), eq(httpChecks.enabled, true), eq(sites.enabled, true)),
    );
  }

  async getPrimaryCheck(siteId: number) {
    return this.dueChecks().where(and(eq(httpChecks.siteId, siteId), eq(httpChecks.kind, "primary")));
  }

  async countEnabledHttpChecks(): Promise<number> {
    const row = await this.db
      .select({ count: sql<number>`count(*)` })
      .from(httpChecks)
      .where(eq(httpChecks.enabled, true))
      .get();
    return row?.count ?? 0;
  }

  async createHttpCheck(input: typeof httpChecks.$inferInsert) {
    if (input.enabled !== false && (await this.countEnabledHttpChecks()) >= MAX_ENABLED_CHECKS) {
      throw new LimitError("Enabled check limit reached");
    }
    const now = new Date().toISOString();
    const rows = await this.db
      .insert(httpChecks)
      .values({ ...input, createdAt: input.createdAt ?? now, updatedAt: input.updatedAt ?? now })
      .returning();
    return rows[0];
  }

  async updateHttpCheck(id: number, input: Partial<typeof httpChecks.$inferInsert>) {
    if (input.enabled === true) {
      const current = await this.getHttpCheck(id);
      if (current && !current.enabled && (await this.countEnabledHttpChecks()) >= MAX_ENABLED_CHECKS) {
        throw new LimitError("Enabled check limit reached");
      }
    }
    const rows = await this.db
      .update(httpChecks)
      .set({ ...input, updatedAt: new Date().toISOString() })
      .where(eq(httpChecks.id, id))
      .returning();
    return rows[0];
  }

  async deleteHttpCheck(id: number): Promise<void> {
    const check = await this.getHttpCheck(id);
    if (check?.kind === "primary") throw new LimitError("Primary check cannot be deleted");
    if (!check) return;
    await this.db.batch([
      this.db.delete(httpChecks).where(eq(httpChecks.id, id)),
      // Remember the decision so the next discovery run does not bring the endpoint back.
      this.db
        .update(discoveryCandidates)
        .set({ decision: "suppressed" })
        .where(
          and(
            eq(discoveryCandidates.siteId, check.siteId),
            eq(discoveryCandidates.normalizedUrl, check.url),
            eq(discoveryCandidates.method, check.method),
          ),
        ),
    ]);
  }

  async saveHttpCheckSecret(checkId: number, envelopeJson: string, keyVersion = 1) {
    const now = new Date().toISOString();
    await this.db
      .insert(httpCheckSecrets)
      .values({ checkId, envelopeJson, keyVersion, updatedAt: now })
      .onConflictDoUpdate({
        target: httpCheckSecrets.checkId,
        set: { envelopeJson, keyVersion, updatedAt: now },
      });
  }

  async deleteHttpCheckSecret(checkId: number) {
    await this.db.delete(httpCheckSecrets).where(eq(httpCheckSecrets.checkId, checkId));
  }

  async getHttpCheckSecret(checkId: number) {
    return this.db.select().from(httpCheckSecrets).where(eq(httpCheckSecrets.checkId, checkId)).get();
  }

  /**
   * Daily statistics count minutes, not checks: a failing site is checked every minute and a healthy
   * one perhaps every 15, so counting checks would make a short outage look 15 times longer. A
   * success stands for the time since the previous check, at most one interval. A failure stands for
   * its own minute, because the check before it passed or was itself a minute ago.
   */
  private representedMinutes(checkId: number, checkedAt: string) {
    return sql<number>`(SELECT CASE
        WHEN c.last_checked_at IS NULL OR c.last_checked_at < c.updated_at THEN 1
        ELSE MAX(1, MIN(s.check_interval_minutes, CAST(ROUND((julianday(${checkedAt}) - julianday(c.last_checked_at)) * 1440) AS INTEGER)))
      END FROM http_checks c JOIN sites s ON s.id = c.site_id WHERE c.id = ${checkId})`;
  }

  async recordHttpCheckResult(input: typeof httpCheckResults.$inferInsert): Promise<boolean> {
    const inserted = await this.db
      .insert(httpCheckResults)
      .values(input)
      .onConflictDoNothing({ target: httpCheckResults.runKey })
      .returning({ id: httpCheckResults.id });
    if (inserted.length === 0) return false;
    if (!input.manual) {
      const updateCheck = this.db
          .update(httpChecks)
          .set({
            currentStatus: input.state,
            lastCheckedAt: input.checkedAt,
            lastLatencyMs: input.latencyMs,
            lastReason: input.reason,
          })
          .where(
            and(
              eq(httpChecks.id, input.checkId),
              // A slow run must not overwrite the outcome of a newer one.
              or(isNull(httpChecks.lastCheckedAt), lte(httpChecks.lastCheckedAt, input.checkedAt)),
            ),
          );
      if (input.maintenance) {
        // Planned work is not downtime, so it never reaches the uptime figures.
        await updateCheck;
        return true;
      }
      const up = input.state === "healthy" || input.state === "degraded" ? 1 : 0;
      // Only successful responses describe how fast a site is; a timeout would drown them out.
      const latency = up ? input.latencyMs : 0;
      const minutes = up ? this.representedMinutes(input.checkId, input.checkedAt) : sql<number>`1`;
      await this.db.batch([
        // Before the check is updated, because the weight depends on its previous run.
        this.db
          .insert(checkDailyStats)
          .values({
            checkId: input.checkId,
            day: input.checkedAt.slice(0, 10),
            total: minutes,
            up: sql`${minutes} * ${up}`,
            latencyTotalMs: sql`${minutes} * ${latency}`,
          })
          .onConflictDoUpdate({
            target: [checkDailyStats.checkId, checkDailyStats.day],
            set: {
              total: sql`${checkDailyStats.total} + excluded.total`,
              up: sql`${checkDailyStats.up} + excluded.up`,
              latencyTotalMs: sql`${checkDailyStats.latencyTotalMs} + excluded.latency_total_ms`,
            },
          }),
        updateCheck,
      ]);
    }
    return true;
  }

  async createDiscoveryRun(siteId: number, startedAt = new Date().toISOString()) {
    const rows = await this.db
      .insert(discoveryRuns)
      .values({ siteId, status: "running", startedAt })
      .returning();
    return rows[0];
  }

  async completeDiscoveryRun(
    id: number,
    input: {
      status: "completed" | "partial" | "failed";
      candidatesFound: number;
      activatedCount: number;
      warnings: string[];
      completedAt?: string;
    },
  ) {
    await this.db
      .update(discoveryRuns)
      .set({
        status: input.status,
        candidatesFound: input.candidatesFound,
        activatedCount: input.activatedCount,
        warningsJson: JSON.stringify(input.warnings),
        completedAt: input.completedAt ?? new Date().toISOString(),
      })
      .where(eq(discoveryRuns.id, id));
  }

  async upsertDiscoveryCandidate(input: typeof discoveryCandidates.$inferInsert) {
    await this.db
      .insert(discoveryCandidates)
      .values(input)
      .onConflictDoUpdate({
        target: [
          discoveryCandidates.siteId,
          discoveryCandidates.normalizedUrl,
          discoveryCandidates.method,
        ],
        set: {
          source: input.source,
          confidence: input.confidence,
          decision: input.decision,
          lastSeenAt: input.lastSeenAt,
        },
      });
  }

  async listDiscoveryCandidates(siteId: number) {
    return this.db
      .select()
      .from(discoveryCandidates)
      .where(eq(discoveryCandidates.siteId, siteId))
      .orderBy(desc(discoveryCandidates.confidence));
  }

  async getOpenSiteIncident(siteId: number) {
    return (await this.db
      .select()
      .from(siteIncidents)
      .where(and(eq(siteIncidents.siteId, siteId), isNull(siteIncidents.closedAt)))
      .get()) ?? null;
  }

  async openSiteIncident(input: typeof siteIncidents.$inferInsert) {
    const rows = await this.db.insert(siteIncidents).values(input).onConflictDoNothing().returning();
    if (!rows[0]) {
      const existing = await this.getOpenSiteIncident(input.siteId);
      if (!existing) throw new Error("Incident could not be opened");
      return { ...existing, created: false };
    }
    await this.db.insert(incidentEvents).values({
      incidentId: rows[0].id,
      kind: "opened",
      occurredAt: input.openedAt,
      message: input.openingMessage,
    });
    return { ...rows[0], created: true };
  }

  private async touchIncident(incidentId: number, failedAt: string) {
    await this.db
      .update(siteIncidents)
      .set({ latestFailureAt: failedAt })
      .where(eq(siteIncidents.id, incidentId));
  }

  async listOpenIncidentSiteIds(): Promise<number[]> {
    const rows = await this.db
      .select({ siteId: siteIncidents.siteId })
      .from(siteIncidents)
      .where(isNull(siteIncidents.closedAt));
    return rows.map((row) => row.siteId);
  }

  /**
   * Brings incidents and site status back in line with what is actually being monitored.
   * Paused or deleted targets can never report a recovery themselves, so without this an
   * incident they belong to would stay open forever.
   */
  async settleSites(now: string): Promise<void> {
    // Incident and first member are written separately; leave brand-new incidents alone.
    const settledBefore = new Date(new Date(now).getTime() - 90_000).toISOString();
    const [, , closed] = await this.binding.batch<{ id: number }>([
      this.binding
        .prepare(
          `UPDATE incident_checks SET recovered_at = ?1 WHERE recovered_at IS NULL AND check_id IN (
             SELECT c.id FROM http_checks c JOIN sites s ON s.id = c.site_id WHERE c.enabled = 0 OR s.enabled = 0
           )`,
        )
        .bind(now),
      this.binding
        .prepare(
          `UPDATE incident_journeys SET recovered_at = ?1 WHERE recovered_at IS NULL AND journey_id IN (
             SELECT j.id FROM journeys j JOIN sites s ON s.id = j.site_id WHERE j.enabled = 0 OR s.enabled = 0
           )`,
        )
        .bind(now),
      this.binding
        .prepare(
          `UPDATE site_incidents SET closed_at = ?1
           WHERE closed_at IS NULL AND latest_failure_at < ?2
             AND NOT EXISTS (SELECT 1 FROM incident_checks m WHERE m.incident_id = site_incidents.id AND m.recovered_at IS NULL)
             AND NOT EXISTS (SELECT 1 FROM incident_journeys m WHERE m.incident_id = site_incidents.id AND m.recovered_at IS NULL)
           RETURNING id`,
        )
        .bind(now, settledBefore),
    ]);
    if (closed.results.length > 0) {
      await this.db.insert(incidentEvents).values(
        closed.results.map(({ id }) => ({
          incidentId: id,
          kind: "closed" as const,
          occurredAt: now,
          message: "Closed because no affected target is monitored any more",
        })),
      );
    }
    await this.binding
      .prepare(
        `WITH expected AS (
           SELECT s.id, CASE
             WHEN EXISTS (SELECT 1 FROM site_incidents i WHERE i.site_id = s.id AND i.closed_at IS NULL) THEN 'down'
             WHEN EXISTS (SELECT 1 FROM http_checks c WHERE c.site_id = s.id AND c.enabled = 1 AND c.current_status = 'degraded') THEN 'degraded'
             WHEN EXISTS (SELECT 1 FROM http_checks c WHERE c.site_id = s.id AND c.enabled = 1 AND c.current_status = 'healthy') THEN 'healthy'
             ELSE 'unknown' END AS status
           FROM sites s
         )
         UPDATE sites SET current_status = expected.status, updated_at = ?1
         FROM expected WHERE expected.id = sites.id AND sites.current_status <> expected.status`,
      )
      .bind(now)
      .run();
  }

  async joinIncidentCheck(
    incidentId: number,
    checkId: number,
    failedAt: string,
    message: string,
  ): Promise<boolean> {
    const inserted = await this.db
      .insert(incidentChecks)
      .values({
        incidentId,
        checkId,
        firstFailedAt: failedAt,
        lastFailedAt: failedAt,
      })
      .onConflictDoNothing({ target: [incidentChecks.incidentId, incidentChecks.checkId] })
      .returning({ checkId: incidentChecks.checkId });
    if (inserted.length === 0) {
      const key = and(eq(incidentChecks.incidentId, incidentId), eq(incidentChecks.checkId, checkId));
      const known = await this.db.select().from(incidentChecks).where(key).get();
      await this.db.update(incidentChecks).set({ lastFailedAt: failedAt, recoveredAt: null }).where(key);
      if (known && !known.recoveredAt) {
        // Still failing: the timeline records changes, not every minute of an outage.
        await this.touchIncident(incidentId, failedAt);
        return false;
      }
    }
    await this.db.insert(incidentEvents).values({
      incidentId,
      checkId,
      kind: inserted.length ? "joined" : "failed",
      occurredAt: failedAt,
      message,
    });
    await this.touchIncident(incidentId, failedAt);
    return inserted.length > 0;
  }

  async recoverIncidentCheck(
    incidentId: number,
    checkId: number,
    recoveredAt: string,
    message: string,
  ) {
    await this.db
      .update(incidentChecks)
      .set({ recoveredAt })
      .where(
        and(
          eq(incidentChecks.incidentId, incidentId),
          eq(incidentChecks.checkId, checkId),
          isNull(incidentChecks.recoveredAt),
        ),
      );
    await this.db.insert(incidentEvents).values({
      incidentId,
      checkId,
      kind: "recovered",
      occurredAt: recoveredAt,
      message,
    });
  }

  async countActiveIncidentChecks(incidentId: number): Promise<number> {
    const row = await this.db
      .select({ count: sql<number>`count(*)` })
      .from(incidentChecks)
      .where(and(eq(incidentChecks.incidentId, incidentId), isNull(incidentChecks.recoveredAt)))
      .get();
    return row?.count ?? 0;
  }

  async listActiveIncidentCheckIds(incidentId: number): Promise<number[]> {
    const rows = await this.db
      .select({ checkId: incidentChecks.checkId })
      .from(incidentChecks)
      .where(and(eq(incidentChecks.incidentId, incidentId), isNull(incidentChecks.recoveredAt)));
    return rows.map((row) => row.checkId);
  }

  async joinIncidentJourney(
    incidentId: number,
    journeyId: number,
    failedAt: string,
    message: string,
  ): Promise<boolean> {
    const inserted = await this.db
      .insert(incidentJourneys)
      .values({
        incidentId,
        journeyId,
        firstFailedAt: failedAt,
        lastFailedAt: failedAt,
      })
      .onConflictDoNothing({ target: [incidentJourneys.incidentId, incidentJourneys.journeyId] })
      .returning({ journeyId: incidentJourneys.journeyId });
    if (inserted.length === 0) {
      const key = and(
        eq(incidentJourneys.incidentId, incidentId),
        eq(incidentJourneys.journeyId, journeyId),
      );
      const known = await this.db.select().from(incidentJourneys).where(key).get();
      await this.db.update(incidentJourneys).set({ lastFailedAt: failedAt, recoveredAt: null }).where(key);
      if (known && !known.recoveredAt) {
        await this.touchIncident(incidentId, failedAt);
        return false;
      }
    }
    await this.db.insert(incidentEvents).values({
      incidentId,
      kind: inserted.length ? "joined" : "failed",
      occurredAt: failedAt,
      message,
    });
    await this.touchIncident(incidentId, failedAt);
    return inserted.length > 0;
  }

  async recoverIncidentJourney(
    incidentId: number,
    journeyId: number,
    recoveredAt: string,
    message: string,
  ) {
    await this.db
      .update(incidentJourneys)
      .set({ recoveredAt })
      .where(
        and(
          eq(incidentJourneys.incidentId, incidentId),
          eq(incidentJourneys.journeyId, journeyId),
          isNull(incidentJourneys.recoveredAt),
        ),
      );
    await this.db.insert(incidentEvents).values({
      incidentId,
      kind: "recovered",
      occurredAt: recoveredAt,
      message,
    });
  }

  async isIncidentJourneyActive(incidentId: number, journeyId: number): Promise<boolean> {
    return Boolean(
      await this.db
        .select({ journeyId: incidentJourneys.journeyId })
        .from(incidentJourneys)
        .where(
          and(
            eq(incidentJourneys.incidentId, incidentId),
            eq(incidentJourneys.journeyId, journeyId),
            isNull(incidentJourneys.recoveredAt),
          ),
        )
        .get(),
    );
  }

  async countActiveIncidentTargets(incidentId: number): Promise<number> {
    const [checkCount, journeyCount] = await Promise.all([
      this.countActiveIncidentChecks(incidentId),
      this.db
        .select({ count: sql<number>`count(*)` })
        .from(incidentJourneys)
        .where(and(eq(incidentJourneys.incidentId, incidentId), isNull(incidentJourneys.recoveredAt)))
        .get(),
    ]);
    return checkCount + (journeyCount?.count ?? 0);
  }

  async closeSiteIncident(incidentId: number, closedAt: string, message: string) {
    await this.db.batch([
      this.db.update(siteIncidents).set({ closedAt }).where(eq(siteIncidents.id, incidentId)),
      this.db.insert(incidentEvents).values({
        incidentId,
        kind: "closed",
        occurredAt: closedAt,
        message,
      }),
    ]);
  }

  async setSiteStatus(siteId: number, currentStatus: typeof sites.$inferInsert.currentStatus) {
    await this.db
      .update(sites)
      .set({ currentStatus, updatedAt: new Date().toISOString() })
      .where(and(eq(sites.id, siteId), ne(sites.currentStatus, currentStatus ?? "unknown")));
  }

  async listJourneys(siteId: number) {
    const rows = await this.db.select().from(journeys).where(eq(journeys.siteId, siteId));
    return Promise.all(
      rows.map(async (journey) => ({
        ...journey,
        steps: await this.db
          .select()
          .from(journeySteps)
          .where(eq(journeySteps.journeyId, journey.id))
          .orderBy(asc(journeySteps.position)),
        secretsConfigured: Boolean(
          await this.db
            .select({ journeyId: journeySecrets.journeyId })
            .from(journeySecrets)
            .where(eq(journeySecrets.journeyId, journey.id))
            .get(),
        ),
        evidence: await this.db
          .select({ id: journeyEvidence.id, createdAt: journeyEvidence.createdAt })
          .from(journeyEvidence)
          .where(eq(journeyEvidence.journeyId, journey.id))
          .orderBy(desc(journeyEvidence.id)),
      })),
    );
  }

  async getJourney(id: number) {
    const journey = await this.db.select().from(journeys).where(eq(journeys.id, id)).get();
    if (!journey) return null;
    const steps = await this.db
      .select()
      .from(journeySteps)
      .where(eq(journeySteps.journeyId, id))
      .orderBy(asc(journeySteps.position));
    return { ...journey, steps };
  }

  async createJourney(input: typeof journeys.$inferInsert) {
    const now = new Date().toISOString();
    const rows = await this.db
      .insert(journeys)
      .values({ ...input, createdAt: input.createdAt ?? now, updatedAt: input.updatedAt ?? now })
      .returning();
    return rows[0];
  }

  async updateJourney(id: number, input: Partial<typeof journeys.$inferInsert>) {
    const rows = await this.db
      .update(journeys)
      .set({ ...input, updatedAt: new Date().toISOString() })
      .where(eq(journeys.id, id))
      .returning();
    return rows[0];
  }

  async deleteJourney(id: number) {
    await this.db.delete(journeys).where(eq(journeys.id, id));
  }

  async replaceJourneySteps(
    journeyId: number,
    steps: Array<{ position: number; type: string; configJson: string }>,
  ) {
    const clear = this.db.delete(journeySteps).where(eq(journeySteps.journeyId, journeyId));
    if (steps.length === 0) {
      await clear;
      return;
    }
    // D1 allows 100 bound parameters per statement, so insert steps one by one in a transaction.
    await this.db.batch([
      clear,
      ...steps.map((step) => this.db.insert(journeySteps).values({ journeyId, ...step })),
    ]);
  }

  async saveJourneySecret(journeyId: number, envelopeJson: string, keyVersion = 1) {
    const now = new Date().toISOString();
    await this.db
      .insert(journeySecrets)
      .values({ journeyId, envelopeJson, keyVersion, updatedAt: now })
      .onConflictDoUpdate({
        target: journeySecrets.journeyId,
        set: { envelopeJson, keyVersion, updatedAt: now },
      });
  }

  async getJourneySecret(journeyId: number) {
    return this.db.select().from(journeySecrets).where(eq(journeySecrets.journeyId, journeyId)).get();
  }

  async deleteJourneySecret(journeyId: number) {
    await this.db.delete(journeySecrets).where(eq(journeySecrets.journeyId, journeyId));
  }

  async listDueJourneys(limit = 10) {
    const rows = await this.db
      .select({ journey: journeys })
      .from(journeys)
      .innerJoin(sites, eq(sites.id, journeys.siteId))
      .where(and(eq(journeys.enabled, true), eq(sites.enabled, true)))
      .orderBy(asc(journeys.lastRunAt), asc(journeys.id))
      .limit(limit);
    return rows.map((row) => row.journey);
  }

  async listSitesDueForCertificateCheck(now: Date) {
    const staleBefore = new Date(now.getTime() - 60 * 60_000).toISOString();
    return this.db
      .select()
      .from(sites)
      .where(
        and(
          eq(sites.enabled, true),
          sql`${sites.primaryUrl} LIKE 'https://%'`,
          or(isNull(sites.lastCertificateCheckAt), lte(sites.lastCertificateCheckAt, staleBefore)),
        ),
      );
  }

  /** A failed inspection keeps the last known expiry so the warning threshold still applies. */
  async updateSiteCertificate(
    siteId: number,
    outcome: { expiresAt: string } | { error: string },
    checkedAt: string,
  ) {
    await this.db
      .update(sites)
      .set({
        ...("expiresAt" in outcome
          ? { certificateExpiresAt: outcome.expiresAt, certificateError: null }
          : { certificateError: outcome.error.slice(0, 300) }),
        lastCertificateCheckAt: checkedAt,
      })
      .where(eq(sites.id, siteId));
  }

  async enqueueCertificateNotification(input: {
    siteId: number;
    siteName: string;
    siteUrl: string;
    expiresAt: string;
    occurredAt: string;
  }) {
    const idempotencyKey = `site_${input.siteId}_certificate_${input.occurredAt.slice(0, 13)}`;
    await this.binding.batch(
      alertStatements(this.binding, {
        siteId: input.siteId,
        incidentId: null,
        idempotencyKey,
        event: {
          kind: "certificate",
          name: input.siteName,
          url: input.siteUrl,
          message: `Certificate expires ${input.expiresAt}`,
          occurredAt: input.occurredAt,
        },
      }),
    );
    await this.db
      .update(sites)
      .set({ lastCertificateAlertAt: input.occurredAt, updatedAt: input.occurredAt })
      .where(eq(sites.id, input.siteId));
  }

  async recordJourneyResult(input: typeof journeyResults.$inferInsert): Promise<boolean> {
    const inserted = await this.db
      .insert(journeyResults)
      .values(input)
      .onConflictDoNothing({ target: journeyResults.runKey })
      .returning({ id: journeyResults.id });
    if (inserted.length === 0) return false;
    if (!input.manual) {
      await this.db
        .update(journeys)
        .set({
          currentStatus: input.state,
          lastRunAt: input.checkedAt,
          lastDurationMs: input.durationMs,
          lastMessage: input.message,
          updatedAt: input.checkedAt,
        })
        .where(eq(journeys.id, input.journeyId));
    }
    return true;
  }

  /** Only the latest few screenshots per journey are kept, because they dwarf everything else stored. */
  async saveJourneyEvidence(input: { journeyId: number; runKey: string; imageBase64: string; createdAt: string }): Promise<number> {
    const rows = await this.db
      .insert(journeyEvidence)
      .values(input)
      .onConflictDoUpdate({ target: journeyEvidence.runKey, set: { imageBase64: input.imageBase64 } })
      .returning({ id: journeyEvidence.id });
    await this.binding
      .prepare(
        `DELETE FROM journey_evidence WHERE journey_id = ?1 AND id NOT IN (
           SELECT id FROM journey_evidence WHERE journey_id = ?1 ORDER BY id DESC LIMIT ?2)`,
      )
      .bind(input.journeyId, EVIDENCE_PER_JOURNEY)
      .run();
    return rows[0].id;
  }

  async getJourneyEvidence(id: number): Promise<string | null> {
    return this.binding.prepare("SELECT image_base64 FROM journey_evidence WHERE id = ?1").bind(id).first<string>("image_base64");
  }

  async createNotification(input: typeof notifications.$inferInsert) {
    const rows = await this.db
      .insert(notifications)
      .values(input)
      .onConflictDoNothing({ target: notifications.idempotencyKey })
      .returning();
    return rows[0] ?? null;
  }

  async enqueueIncidentNotification(input: {
    siteId: number;
    incidentId: number;
    kind: "down" | "recovery";
    occurredAt: string;
    siteName: string;
    siteUrl: string;
    message: string;
  }): Promise<void> {
    const idempotencyKey = `site_${input.siteId}_incident_${input.incidentId}_${input.kind}_${compactTime(input.occurredAt)}`.slice(
      0,
      256,
    );
    await this.binding.batch(
      alertStatements(this.binding, {
        siteId: input.siteId,
        incidentId: input.incidentId,
        idempotencyKey,
        event: {
          kind: input.kind,
          name: input.siteName,
          url: input.siteUrl,
          message: input.message,
          occurredAt: input.occurredAt,
        },
      }),
    );
  }

  /** Capped per destination, so a backlog for one never keeps the others waiting. */
  async listDueNotifications(now: string, perDestination = DUE_PER_DESTINATION) {
    return this.db
      .select()
      .from(notifications)
      .where(
        sql`${notifications.id} IN (
          SELECT id FROM (
            SELECT n.id, ROW_NUMBER() OVER (PARTITION BY n.channel_id ORDER BY n.id) AS position
            FROM notifications n LEFT JOIN alert_channels c ON c.id = n.channel_id
            WHERE n.status IN ('pending', 'retry')
              AND (n.next_attempt_at IS NULL OR n.next_attempt_at <= ${now})
              AND (n.channel_id IS NULL OR c.enabled = 1)
          ) WHERE position <= ${perDestination})`,
      )
      .orderBy(asc(notifications.id));
  }

  /**
   * During quiet hours an outage can start and end. Only its final word is worth delivering
   * afterwards, so announcements that were overtaken by a recovery, and all reminders, are dropped.
   */
  async dropOvertakenNotifications(channelId: number | null): Promise<void> {
    await this.binding
      .prepare(
        `UPDATE notifications SET status = 'failed', next_attempt_at = NULL, last_error = 'Overtaken during quiet hours'
         WHERE channel_id IS ?1 AND status IN ('pending', 'retry') AND (kind = 'reminder' OR (kind = 'down' AND EXISTS (
           SELECT 1 FROM notifications r WHERE r.incident_id = notifications.incident_id AND r.kind = 'recovery'
             AND r.channel_id IS notifications.channel_id)))`,
      )
      .bind(channelId)
      .run();
  }

  /**
   * Whether a newer alert on the same channel already says the opposite. Retries are independent, so
   * an outage could otherwise reach PagerDuty after its recovery and stay open there for good.
   */
  async isOvertaken(alert: typeof notifications.$inferSelect, subject: string): Promise<boolean> {
    const kinds = overtakenBy(alert.kind).filter((kind) => kind !== "test");
    if (kinds.length === 0 || alert.channelId === null) return false;
    const newer = await this.db
      .select()
      .from(notifications)
      .where(
        and(
          eq(notifications.channelId, alert.channelId),
          gt(notifications.id, alert.id),
          sql`${notifications.siteId} IS ${alert.siteId}`,
          inArray(notifications.kind, kinds),
        ),
      );
    return newer.some((other) => pageSubject(other) === subject);
  }

  async updateNotification(id: number, input: Partial<typeof notifications.$inferInsert>) {
    await this.db.update(notifications).set(input).where(eq(notifications.id, id));
  }

  async listAlertChannels() {
    return this.db.select().from(alertChannels).orderBy(asc(alertChannels.id));
  }

  async getAlertChannel(id: number) {
    return this.db.select().from(alertChannels).where(eq(alertChannels.id, id)).get();
  }

  async createAlertChannel(input: Pick<typeof alertChannels.$inferInsert, "kind" | "name" | "host" | "envelopeJson">) {
    const existing = await this.db.select({ count: sql<number>`count(*)` }).from(alertChannels).get();
    if ((existing?.count ?? 0) >= MAX_ALERT_CHANNELS) {
      throw new LimitError(`At most ${MAX_ALERT_CHANNELS} alert channels are supported`);
    }
    const now = new Date().toISOString();
    const rows = await this.db.insert(alertChannels).values({ ...input, createdAt: now, updatedAt: now }).returning();
    return rows[0];
  }

  async updateAlertChannel(id: number, input: Partial<typeof alertChannels.$inferInsert>) {
    const now = new Date().toISOString();
    const rows = await this.db
      .update(alertChannels)
      .set({ ...input, updatedAt: now })
      .where(eq(alertChannels.id, id))
      .returning();
    if (rows.length > 0 && input.enabled === false) {
      // Otherwise resuming the channel later would announce outages that are long over.
      await this.db
        .update(notifications)
        .set({ status: "failed", nextAttemptAt: null, lastError: "The channel was paused" })
        .where(and(eq(notifications.channelId, id), inArray(notifications.status, ["pending", "retry"])));
      await this.resolveOperationalWarnings(channelWarningKind(id), null, now);
    }
    return rows[0];
  }

  async deleteAlertChannel(id: number) {
    await this.db.delete(alertChannels).where(eq(alertChannels.id, id));
    await this.resolveOperationalWarnings(channelWarningKind(id), null, new Date().toISOString());
  }

  async listHeartbeats() {
    const [rows, events] = await Promise.all([
      this.db.select().from(heartbeats).orderBy(asc(heartbeats.id)),
      this.binding
        .prepare(
          `SELECT heartbeat_id AS heartbeatId, kind, occurred_at AS occurredAt, message FROM (
             SELECT *, ROW_NUMBER() OVER (PARTITION BY heartbeat_id ORDER BY id DESC) AS position FROM heartbeat_events
           ) WHERE position <= 5 ORDER BY id DESC`,
        )
        .all<{ heartbeatId: number; kind: string; occurredAt: string; message: string }>(),
    ]);
    return rows.map((row) => ({
      ...row,
      events: events.results
        .filter((event) => event.heartbeatId === row.id)
        .map(({ kind, occurredAt, message }) => ({ kind, occurredAt, message })),
    }));
  }

  async listEnabledHeartbeats() {
    return this.db.select().from(heartbeats).where(eq(heartbeats.enabled, true));
  }

  async createHeartbeat(input: { name: string; token: string; periodSeconds: number; graceSeconds: number }) {
    const existing = await this.db.select({ count: sql<number>`count(*)` }).from(heartbeats).get();
    if ((existing?.count ?? 0) >= MAX_HEARTBEATS) {
      throw new LimitError(`At most ${MAX_HEARTBEATS} heartbeats are supported`);
    }
    const now = new Date().toISOString();
    const rows = await this.db
      .insert(heartbeats)
      .values({ ...input, watchedSince: now, createdAt: now, updatedAt: now })
      .returning();
    return rows[0];
  }

  async updateHeartbeat(id: number, input: { name: string; periodSeconds: number; graceSeconds: number }) {
    const rows = await this.db
      .update(heartbeats)
      .set({ ...input, updatedAt: new Date().toISOString() })
      .where(eq(heartbeats.id, id))
      .returning();
    return rows[0];
  }

  /** Pausing and resuming both forget the current state; the schedule restarts on resume. */
  async setHeartbeatEnabled(id: number, enabled: boolean) {
    const now = new Date().toISOString();
    const rows = await this.db
      .update(heartbeats)
      .set({ enabled, currentStatus: "unknown", lastFailAt: null, watchedSince: now, updatedAt: now })
      .where(and(eq(heartbeats.id, id), ne(heartbeats.enabled, enabled)))
      .returning();
    return rows[0] ?? (await this.db.select().from(heartbeats).where(eq(heartbeats.id, id)).get());
  }

  async deleteHeartbeat(id: number) {
    await this.db.delete(heartbeats).where(eq(heartbeats.id, id));
  }

  async pingHeartbeat(token: string, failed: boolean, at: string) {
    const rows = await this.db
      .update(heartbeats)
      .set(failed ? { lastFailAt: at } : { lastPingAt: at, lastFailAt: null })
      .where(eq(heartbeats.token, token))
      .returning();
    return rows[0];
  }

  /**
   * Applies a state change together with its history entry and alerts. Everything is skipped if the
   * heartbeat changed since it was read, for example because a ping arrived in the meantime.
   */
  async transitionHeartbeat(row: typeof heartbeats.$inferSelect, change: HeartbeatTransition): Promise<void> {
    const values = [row.id, row.currentStatus, row.lastPingAt, row.lastFailAt, row.watchedSince];
    const unchanged = (first: number) =>
      `EXISTS (SELECT 1 FROM heartbeats h WHERE h.id = ?${first} AND h.enabled = 1 AND h.current_status = ?${first + 1}
         AND h.last_ping_at IS ?${first + 2} AND h.last_fail_at IS ?${first + 3} AND h.watched_since = ?${first + 4})`;
    const statements: D1PreparedStatement[] = [];
    if (change.event) {
      const { kind, message, occurredAt } = change.event;
      const alertKind = kind === "recovered" ? "recovery" : "down";
      statements.push(
        ...alertStatements(
          this.binding,
          {
            siteId: null,
            incidentId: null,
            idempotencyKey: `heartbeat_${row.id}_${kind}_${compactTime(occurredAt)}`,
            event: { kind: alertKind, name: row.name, url: null, message, occurredAt },
          },
          unchanged(7),
          values,
        ),
        this.binding
          .prepare(
            `INSERT INTO heartbeat_events (heartbeat_id, kind, occurred_at, message)
             SELECT ?1, ?6, ?7, ?8 WHERE ${unchanged(1)}`,
          )
          .bind(...values, kind, occurredAt, message),
      );
    }
    statements.push(
      this.binding.prepare(`UPDATE heartbeats SET current_status = ?6 WHERE id = ?1 AND ${unchanged(1)}`).bind(...values, change.status),
    );
    await this.binding.batch(statements);
  }

  /** Keeps one open warning per site and kind, refreshed while the condition persists. */
  async createOperationalWarning(
    kind: string,
    message: string,
    siteId: number | null = null,
    occurredAt = new Date().toISOString(),
  ) {
    const refreshed = await this.db
      .update(operationalWarnings)
      .set({ message, occurredAt })
      .where(
        and(
          eq(operationalWarnings.kind, kind),
          siteId === null ? isNull(operationalWarnings.siteId) : eq(operationalWarnings.siteId, siteId),
          isNull(operationalWarnings.resolvedAt),
        ),
      )
      .returning({ id: operationalWarnings.id });
    if (refreshed.length === 0) {
      await this.db.insert(operationalWarnings).values({ siteId, kind, message, occurredAt });
    }
  }

  async resolveOperationalWarnings(kind: string, siteId: number | null, resolvedAt: string) {
    await this.db
      .update(operationalWarnings)
      .set({ resolvedAt })
      .where(
        and(
          eq(operationalWarnings.kind, kind),
          siteId === null ? isNull(operationalWarnings.siteId) : eq(operationalWarnings.siteId, siteId),
          isNull(operationalWarnings.resolvedAt),
        ),
      );
  }

  async listGlobalWarnings() {
    return this.db
      .select()
      .from(operationalWarnings)
      .where(
        and(
          isNull(operationalWarnings.siteId),
          isNull(operationalWarnings.resolvedAt),
          gte(operationalWarnings.occurredAt, new Date(Date.now() - WARNING_TTL_MS).toISOString()),
        ),
      )
      .orderBy(desc(operationalWarnings.occurredAt));
  }

  /** Deletes in bounded batches until caught up; ingest can exceed 150,000 results a day. */
  async deleteExpiredSiteData(cutoff: string, batchSize = 5_000, maxBatches = 20): Promise<number> {
    const statements = [
      // Join order matters: driving from the parent uses the (parent, time) index instead of a full scan.
      `DELETE FROM http_check_results WHERE id IN (
         SELECT r.id FROM http_checks c CROSS JOIN http_check_results r
           ON r.check_id = c.id AND r.checked_at < ?1 LIMIT ?2)`,
      `DELETE FROM journey_results WHERE id IN (
         SELECT r.id FROM journeys j CROSS JOIN journey_results r
           ON r.journey_id = j.id AND r.checked_at < ?1 LIMIT ?2)`,
      // The summary of an incident stays for reports, everything recorded about it goes with the raw results.
      ...["incident_events", "incident_checks", "incident_journeys", "incident_notes"].map(
        // Starts at the oldest incident that still has details, so kept summaries are not read every hour.
        // The + keeps SQLite on that range instead of walking every closed incident.
        (table) => `DELETE FROM ${table} WHERE rowid IN (
         SELECT e.rowid FROM site_incidents i CROSS JOIN ${table} e ON e.incident_id = i.id
         WHERE i.id >= (SELECT MIN(incident_id) FROM ${table}) AND +i.closed_at < ?1 LIMIT ?2)`,
      ),
      `DELETE FROM notifications WHERE id IN (SELECT id FROM notifications WHERE created_at < ?1 LIMIT ?2)`,
      `DELETE FROM heartbeat_events WHERE id IN (
         SELECT id FROM heartbeat_events WHERE occurred_at < ?1 LIMIT ?2)`,
      `DELETE FROM discovery_runs WHERE id IN (SELECT id FROM discovery_runs WHERE started_at < ?1 LIMIT ?2)`,
      `DELETE FROM operational_warnings WHERE id IN (
         SELECT id FROM operational_warnings WHERE occurred_at < ?1 LIMIT ?2)`,
      `DELETE FROM journey_evidence WHERE id IN (SELECT id FROM journey_evidence WHERE created_at < ?1 LIMIT ?2)`,
      // The activity log is kept for 90 days.
      `DELETE FROM audit_log WHERE id IN (
         SELECT id FROM audit_log WHERE occurred_at < strftime('%Y-%m-%dT%H:%M:%fZ', ?1, '-60 days') LIMIT ?2)`,
      `DELETE FROM login_attempts WHERE client IN (
         SELECT client FROM login_attempts WHERE window_started_at < ?1 LIMIT ?2)`,
      `DELETE FROM leases WHERE key IN (SELECT key FROM leases WHERE expires_at < ?1 LIMIT ?2)`,
    ];
    const history = [
      `DELETE FROM site_incidents WHERE id IN (SELECT id FROM site_incidents WHERE closed_at < ?1 LIMIT ?2)`,
      `DELETE FROM check_daily_stats WHERE (check_id, day) IN (
         SELECT d.check_id, d.day FROM http_checks c CROSS JOIN check_daily_stats d
           ON d.check_id = c.id AND d.day < ?1 LIMIT ?2)`,
    ];
    const historyDay = historyStartFor(cutoff);
    let deleted = 0;
    for (const [statement, before] of [
      ...statements.map((sql) => [sql, cutoff]),
      ...history.map((sql) => [sql, historyDay]),
    ]) {
      for (let batch = 0; batch < maxBatches; batch += 1) {
        const result = await this.binding.prepare(statement).bind(before, batchSize).run();
        const changes = result.meta.changes ?? 0;
        deleted += changes;
        if (changes < batchSize) break;
      }
    }
    return deleted;
  }
}

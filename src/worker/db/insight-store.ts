import type { AlertEvent } from "../domain/alert-channels";
import type { MaintenanceWindow } from "../domain/maintenance";
import { retentionCutoff } from "../domain/retention";
import { alertStatements, compactTime } from "./alert-queue";

export interface DomainRow {
  siteId: number;
  siteName: string;
  siteUrl: string;
  dnsAddresses: number;
  host: string | null;
  zone: string | null;
  expiresAt: string | null;
  expiryCheckedAt: string | null;
  expiryError: string | null;
  alertedThreshold: number | null;
  recordsJson: string | null;
  pendingJson: string | null;
  dnsCheckedAt: string | null;
  dnsError: string | null;
}

export type DomainState = Omit<DomainRow, "siteName" | "siteUrl" | "dnsAddresses" | "host"> & { host: string };

const dayOffset = (days: number, now: Date) =>
  new Date(now.getTime() - days * 24 * 60 * 60_000).toISOString().slice(0, 10);

/** Queries behind reminders, slowdowns, domain watching, the weekly summary and the status page. */
export class InsightStore {
  constructor(private readonly database: D1Database) {}

  private async all<T>(sql: string, ...values: unknown[]): Promise<T[]> {
    return (await this.database.prepare(sql).bind(...values).all<T>()).results;
  }

  // Incidents

  /** Incidents past the detail retention live on only as a line in reports and cannot be worked on. */
  getIncident(id: number) {
    return this.database
      .prepare("SELECT i.id, i.site_id AS siteId, i.closed_at AS closedAt FROM site_incidents i WHERE i.id = ?1 AND (i.closed_at IS NULL OR i.closed_at >= ?2)")
      .bind(id, retentionCutoff().toISOString())
      .first<{ id: number; siteId: number; closedAt: string | null }>();
  }

  async acknowledge(id: number, by: string | null): Promise<void> {
    await this.database
      .prepare("UPDATE site_incidents SET acknowledged_at = ?2, acknowledged_by = ?3 WHERE id = ?1")
      .bind(id, by === null ? null : new Date().toISOString(), by)
      .run();
  }

  async setRootCause(id: number, rootCause: string | null): Promise<void> {
    await this.database.prepare("UPDATE site_incidents SET root_cause = ?2 WHERE id = ?1").bind(id, rootCause).run();
  }

  async addNote(id: number, note: { author: string; body: string; public: boolean }): Promise<void> {
    await this.database
      .prepare("INSERT INTO incident_notes (incident_id, author, body, public, created_at) VALUES (?1, ?2, ?3, ?4, ?5)")
      .bind(id, note.author, note.body, note.public ? 1 : 0, new Date().toISOString())
      .run();
  }

  async deleteNote(incidentId: number, noteId: number): Promise<void> {
    await this.database.prepare("DELETE FROM incident_notes WHERE id = ?1 AND incident_id = ?2").bind(noteId, incidentId).run();
  }

  /** Outages nobody has acknowledged whose last announcement is older than the interval. */
  dueReminders(before: string) {
    return this.all<{ id: number; siteId: number; name: string; url: string; openedAt: string; message: string }>(
      `SELECT i.id, i.site_id AS siteId, s.name, s.primary_url AS url, i.opened_at AS openedAt, i.opening_message AS message
       FROM site_incidents i JOIN sites s ON s.id = i.site_id
       WHERE i.closed_at IS NULL AND i.acknowledged_at IS NULL AND s.enabled = 1
         AND COALESCE(i.last_reminder_at, i.opened_at) <= ?1`,
      before,
    );
  }

  async remind(incident: { id: number; siteId: number }, before: string, event: AlertEvent): Promise<void> {
    const due = "closed_at IS NULL AND acknowledged_at IS NULL AND COALESCE(last_reminder_at, opened_at) <=";
    await this.database.batch([
      ...alertStatements(
        this.database,
        {
          siteId: incident.siteId,
          incidentId: incident.id,
          idempotencyKey: `incident_${incident.id}_reminder_${compactTime(event.occurredAt)}`,
          event,
        },
        `EXISTS (SELECT 1 FROM site_incidents WHERE id = ?2 AND ${due} ?7)`,
        [before],
      ),
      this.database
        .prepare(`UPDATE site_incidents SET last_reminder_at = ?2 WHERE id = ?1 AND ${due} ?3`)
        .bind(incident.id, event.occurredAt, before),
    ]);
  }

  // Slowdowns

  /** The primary check of every site that can be judged, with what is normal for it. */
  slowCandidates(now: Date) {
    return this.all<{
      siteId: number;
      name: string;
      url: string;
      factor: number;
      slowSince: string | null;
      checkId: number;
      samples: number;
      normalMs: number;
      intervalMinutes: number;
    }>(
      `SELECT s.id AS siteId, s.name, s.primary_url AS url, s.slow_factor AS factor, s.slow_since AS slowSince,
         s.check_interval_minutes AS intervalMinutes, c.id AS checkId, SUM(d.up) AS samples, 1.0 * SUM(d.latency_total_ms) / SUM(d.up) AS normalMs
       FROM sites s
       JOIN http_checks c ON c.site_id = s.id AND c.kind = 'primary' AND c.enabled = 1
       JOIN check_daily_stats d ON d.check_id = c.id AND d.day >= ?1 AND d.day < ?2
       WHERE s.enabled = 1 AND s.slow_factor > 0 AND s.current_status <> 'down'
       GROUP BY s.id HAVING SUM(d.up) > 0`,
      dayOffset(7, now),
      dayOffset(0, now),
    );
  }

  /** One value per interval: the every-minute checks during an outage must not stand for hours of a quiet site. */
  async recentLatencies(checkId: number, now: Date, intervalMinutes: number, window: { minutes: number; limit: number }): Promise<number[]> {
    const rows = await this.all<{ latency: number }>(
      `SELECT latency_ms AS latency, MAX(checked_at) AS at FROM http_check_results
       WHERE check_id = ?1 AND checked_at >= ?2 AND manual = 0 AND maintenance = 0 AND state IN ('healthy', 'degraded')
       GROUP BY CAST(strftime('%s', checked_at) AS INTEGER) / CAST(60 * ?3 AS INTEGER) ORDER BY at DESC LIMIT ?4`,
      checkId,
      new Date(now.getTime() - window.minutes * 60_000).toISOString(),
      intervalMinutes,
      window.limit,
    );
    return rows.map((row) => row.latency);
  }

  /** Sites that stopped being judged must not stay marked as slow. */
  async clearIneligibleSlowSites(): Promise<void> {
    await this.database
      .prepare("UPDATE sites SET slow_since = NULL WHERE slow_since IS NOT NULL AND (enabled = 0 OR slow_factor = 0)")
      .run();
  }

  async setSlow(siteId: number, slow: boolean, event: AlertEvent): Promise<void> {
    const guard = `slow_since IS ${slow ? "" : "NOT "}NULL`;
    await this.database.batch([
      ...alertStatements(
        this.database,
        {
          siteId,
          incidentId: null,
          idempotencyKey: `site_${siteId}_${slow ? "slow" : "normal"}_${compactTime(event.occurredAt)}`,
          event,
        },
        `EXISTS (SELECT 1 FROM sites WHERE id = ?1 AND ${guard})`,
      ),
      this.database
        .prepare(`UPDATE sites SET slow_since = ?2 WHERE id = ?1 AND ${guard}`)
        .bind(siteId, slow ? event.occurredAt : null),
    ]);
  }

  // Domains

  /** Records hourly, or after five minutes when a change awaits confirmation. Expiry daily. */
  dueDomains(now: Date) {
    const ago = (minutes: number) => new Date(now.getTime() - minutes * 60_000).toISOString();
    return this.all<DomainRow>(
      `SELECT s.id AS siteId, s.name AS siteName, s.primary_url AS siteUrl, s.dns_addresses AS dnsAddresses,
         d.host, d.zone, d.expires_at AS expiresAt, d.expiry_checked_at AS expiryCheckedAt, d.expiry_error AS expiryError,
         d.alerted_threshold AS alertedThreshold, d.records_json AS recordsJson, d.pending_json AS pendingJson,
         d.dns_checked_at AS dnsCheckedAt, d.dns_error AS dnsError
       FROM sites s LEFT JOIN site_domains d ON d.site_id = s.id
       WHERE s.enabled = 1 AND s.domain_monitoring = 1
         AND (d.dns_checked_at IS NULL OR d.dns_checked_at <= ?1 OR (d.pending_json <> '{}' AND d.dns_checked_at <= ?2))
       ORDER BY d.dns_checked_at`,
      ago(60),
      ago(5),
    );
  }

  async saveDomain(state: DomainState, alerts: AlertEvent[]): Promise<void> {
    await this.database.batch([
      ...alerts.flatMap((event) =>
        alertStatements(this.database, {
          siteId: state.siteId,
          incidentId: null,
          idempotencyKey: `site_${state.siteId}_${event.kind}_${compactTime(event.occurredAt)}`,
          event,
        }),
      ),
      this.database
        .prepare(
          `INSERT INTO site_domains (site_id, host, zone, expires_at, expiry_checked_at, expiry_error, alerted_threshold,
             records_json, pending_json, dns_checked_at, dns_error)
           VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)
           ON CONFLICT (site_id) DO UPDATE SET host = ?2, zone = ?3, expires_at = ?4, expiry_checked_at = ?5,
             expiry_error = ?6, alerted_threshold = ?7, records_json = ?8, pending_json = ?9, dns_checked_at = ?10, dns_error = ?11`,
        )
        .bind(
          state.siteId, state.host, state.zone, state.expiresAt, state.expiryCheckedAt, state.expiryError,
          state.alertedThreshold, state.recordsJson ?? "{}", state.pendingJson ?? "{}", state.dnsCheckedAt, state.dnsError,
        ),
    ]);
  }

  // Weekly summary

  lastSummaryAt() {
    return this.database.prepare("SELECT value FROM system_state WHERE key = 'last_summary'").first<string>("value");
  }

  async weekly(from: string, to: string) {
    const [siteRows, incidentRows, missedRows] = await this.database.batch<Record<string, unknown>>([
      this.database
        .prepare(
          `SELECT s.id, s.name, SUM(d.total) AS total, SUM(d.up) AS up, SUM(d.latency_total_ms) AS latency
           FROM sites s LEFT JOIN http_checks c ON c.site_id = s.id
           LEFT JOIN check_daily_stats d ON d.check_id = c.id AND d.day >= ?1 AND d.day < ?2
           WHERE s.enabled = 1 GROUP BY s.id ORDER BY s.name`,
        )
        .bind(from.slice(0, 10), to.slice(0, 10)),
      this.database
        .prepare(
          `SELECT site_id AS siteId, COUNT(*) AS incidents,
             SUM((julianday(MIN(COALESCE(closed_at, ?2), ?2)) - julianday(MAX(opened_at, ?1))) * 86400) AS seconds
           FROM site_incidents WHERE opened_at < ?2 AND (closed_at IS NULL OR closed_at > ?1) GROUP BY site_id`,
        )
        .bind(from, to),
      this.database
        .prepare("SELECT COUNT(*) AS missed FROM heartbeat_events WHERE kind <> 'recovered' AND occurred_at >= ?1 AND occurred_at < ?2")
        .bind(from, to),
    ]);
    return {
      sites: siteRows.results.map((row) => {
        const incidents = incidentRows.results.find((entry) => entry.siteId === row.id);
        const up = Number(row.up ?? 0);
        const total = Number(row.total ?? 0);
        return {
          name: String(row.name),
          uptime: total > 0 ? (100 * up) / total : null,
          latencyMs: up > 0 ? Math.round(Number(row.latency) / up) : null,
          incidents: Number(incidents?.incidents ?? 0),
          downSeconds: Math.round(Number(incidents?.seconds ?? 0)),
        };
      }),
      missedJobs: Number(missedRows.results[0]?.missed ?? 0),
    };
  }

  async sendSummary(startedAt: string, event: AlertEvent): Promise<void> {
    await this.database.batch([
      ...alertStatements(this.database, {
        siteId: null,
        incidentId: null,
        idempotencyKey: `summary_${compactTime(startedAt)}`,
        event,
      }),
      this.database
        .prepare("INSERT INTO system_state (key, value) VALUES ('last_summary', ?1) ON CONFLICT (key) DO UPDATE SET value = ?1")
        .bind(startedAt),
    ]);
  }

  // Status page

  async setPublishedSites(siteIds: number[]): Promise<void> {
    await this.database
      .prepare(
        `UPDATE sites SET status_visible = id IN (SELECT value FROM json_each(?1)),
           status_key = COALESCE(status_key, lower(hex(randomblob(8))))`,
      )
      .bind(JSON.stringify(siteIds))
      .run();
  }

  /** Everything a visitor may see. Addresses, checks and failure details are deliberately not selected. */
  async published(now: Date, windows: MaintenanceWindow[]) {
    const since = new Date(now.getTime() - 14 * 24 * 60 * 60_000).toISOString();
    const [siteRows, dailyRows, incidentRows, noteRows] = await this.database.batch<Record<string, unknown>>([
      this.database.prepare("SELECT id, name, current_status AS status, status_key AS key FROM sites WHERE status_visible = 1 AND enabled = 1 ORDER BY name"),
      this.database
        .prepare(
          `SELECT c.site_id AS siteId, d.day, SUM(d.total) AS total, SUM(d.up) AS up
           FROM check_daily_stats d JOIN http_checks c ON c.id = d.check_id JOIN sites s ON s.id = c.site_id
           WHERE s.status_visible = 1 AND s.enabled = 1 AND d.day > ?1 GROUP BY c.site_id, d.day ORDER BY d.day`,
        )
        .bind(dayOffset(30, now)),
      this.database
        .prepare(
          `SELECT i.id, i.site_id AS siteId, i.opened_at AS openedAt, i.closed_at AS closedAt
           FROM site_incidents i JOIN sites s ON s.id = i.site_id
           WHERE s.status_visible = 1 AND s.enabled = 1 AND (i.closed_at IS NULL OR i.closed_at > ?1)
           ORDER BY i.opened_at DESC LIMIT 50`,
        )
        .bind(since),
      this.database
        .prepare(
          `SELECT n.incident_id AS incidentId, n.body, n.created_at AS createdAt
           FROM incident_notes n JOIN site_incidents i ON i.id = n.incident_id JOIN sites s ON s.id = i.site_id
           WHERE n.public = 1 AND s.status_visible = 1 AND s.enabled = 1 AND (i.closed_at IS NULL OR i.closed_at > ?1)
           ORDER BY n.id DESC LIMIT 200`,
        )
        .bind(since),
    ]);
    const visible = siteRows.results.map((row) => ({ id: Number(row.id), name: String(row.name), status: String(row.status), key: row.key as string | null }));
    return {
      sites: visible,
      windows: windows.filter((window) => window.enabled && window.announce && visible.some((site) => window.allSites || window.siteIds.includes(site.id))),
      daily: dailyRows.results as Array<{ siteId: number; day: string; total: number; up: number }>,
      incidents: incidentRows.results as Array<{ id: number; siteId: number; openedAt: string; closedAt: string | null }>,
      notes: noteRows.results as Array<{ incidentId: number; body: string; createdAt: string }>,
    };
  }
}

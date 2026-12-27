export interface ReportSiteRow {
  id: number;
  name: string;
  enabled: number;
  target: number;
  total: number;
  up: number;
  latency: number;
  minutes: number;
  days: number;
}

export interface ReportIncidentRow {
  id: number;
  siteId: number;
  openedAt: string;
  closedAt: string | null;
  cause: string;
}

export class ReportStore {
  constructor(private readonly database: D1Database) {}

  /** `from` and `to` are UTC days, both included; `end` is the first moment after them. */
  async load(from: string, to: string, end: string) {
    const [siteRows, incidentRows] = await this.database.batch<Record<string, unknown>>([
      this.database
        .prepare(
          // total and up are minutes. The checks of a site run side by side, so the one covering most of a day tells
          // how much of it was measured.
          // The join order makes this one key range per check instead of a scan of all history.
          `SELECT s.id, s.name, s.enabled, s.uptime_target AS target, COALESCE(r.total, 0) AS total, COALESCE(r.up, 0) AS up,
             COALESCE(r.latency, 0) AS latency, COALESCE(r.minutes, 0) AS minutes, COALESCE(r.days, 0) AS days
           FROM sites s LEFT JOIN (
             SELECT site_id, SUM(total) AS total, SUM(up) AS up, SUM(latency) AS latency, SUM(minutes) AS minutes, COUNT(*) AS days
             FROM (
               SELECT c.site_id, d.day, SUM(d.total) AS total, SUM(d.up) AS up, SUM(d.latency_total_ms) AS latency,
                 MIN(1440, MAX(d.total)) AS minutes
               FROM http_checks c CROSS JOIN check_daily_stats d ON d.check_id = c.id AND d.day BETWEEN ?1 AND ?2
               GROUP BY c.site_id, d.day
             ) GROUP BY site_id
           ) r ON r.site_id = s.id ORDER BY s.name, s.id`,
        )
        .bind(from, to),
      this.database
        .prepare(
          `SELECT id, site_id AS siteId, opened_at AS openedAt, closed_at AS closedAt, substr(COALESCE(root_cause, cause), 1, 300) AS cause
           FROM site_incidents WHERE opened_at < ?2 AND (closed_at IS NULL OR closed_at > ?1) ORDER BY opened_at DESC`,
        )
        .bind(`${from}T00:00:00.000Z`, end),
    ]);
    return {
      sites: siteRows.results as unknown as ReportSiteRow[],
      incidents: incidentRows.results as unknown as ReportIncidentRow[],
    };
  }
}

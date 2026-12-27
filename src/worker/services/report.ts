import { MaintenanceStore } from "../db/maintenance-store";
import { ReportStore } from "../db/report-store";
import { covers, type MaintenanceWindow } from "../domain/maintenance";
import { judgeUptime, utcDay, type ReportPeriod, type UptimeReport } from "../domain/report";
import { latestStart, nextStart } from "../domain/schedule";

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const LISTED_INCIDENTS = 100;
/** Checks can be up to an hour apart, so the time since the last one is not a gap yet. */
const UNMEASURED_MINUTES = 60;
const UNMEASURED_SHARE = 0.01;

type Span = [start: number, end: number];

/** Planned time between two moments, merged so that overlapping windows are counted once. */
export function plannedSpans(windows: MaintenanceWindow[], from: number, until: number): Span[] {
  const spans: Span[] = [];
  for (const window of windows.filter((entry) => entry.enabled)) {
    let start = latestStart(window, new Date(from)) ?? nextStart(window, new Date(from));
    while (start && start.getTime() < until) {
      const end = start.getTime() + window.durationMinutes * MINUTE;
      if (end > from) spans.push([Math.max(start.getTime(), from), Math.min(end, until)]);
      start = nextStart(window, start);
    }
  }
  spans.sort((left, right) => left[0] - right[0]);
  const merged: Span[] = [];
  for (const span of spans) {
    const last = merged.at(-1);
    if (last && span[0] <= last[1]) last[1] = Math.max(last[1], span[1]);
    else merged.push(span);
  }
  return merged;
}

const overlap = (span: Span, planned: Span[]) =>
  planned.reduce((sum, [start, end]) => sum + Math.max(0, Math.min(end, span[1]) - Math.max(start, span[0])), 0);

export async function buildReport(database: D1Database, period: ReportPeriod, now = new Date()): Promise<UptimeReport> {
  const from = Date.parse(period.from);
  const end = Date.parse(period.to) + DAY;
  const until = Math.min(end, now.getTime());
  const [{ sites, incidents }, windows] = await Promise.all([
    new ReportStore(database).load(period.from, period.to, new Date(end).toISOString()),
    new MaintenanceStore(database).list(),
  ]);
  const expectedMinutes = Math.max(1, Math.floor((until - from) / MINUTE));
  const names = new Map(sites.map((site) => [site.id, site.name]));
  // An outage counts only for the days asked about, whenever it began or ended.
  const outages = incidents.map((incident) => {
    const start = Math.max(from, Date.parse(incident.openedAt));
    const span: Span = [start, Math.max(start, Math.min(until, incident.closedAt ? Date.parse(incident.closedAt) : until))];
    return { ...incident, span };
  });

  return {
    ...period,
    generatedAt: now.toISOString(),
    days: Math.round((end - from) / DAY),
    unfinished: period.to >= utcDay(now),
    sites: sites.map((site) => {
      const own = outages.filter((outage) => outage.siteId === site.id);
      const planned = own.length > 0 ? plannedSpans(windows.filter((window) => covers(window, site.id)), from, until) : [];
      const measuredMinutes = Math.min(site.minutes, expectedMinutes);
      const unmeasured = expectedMinutes - measuredMinutes;
      return {
        id: site.id,
        name: site.name,
        enabled: Boolean(site.enabled),
        target: site.target,
        ...judgeUptime({ total: site.total, up: site.up, target: site.target, measuredMinutes }),
        averageMs: site.up > 0 ? Math.round(site.latency / site.up) : null,
        incidents: own.length,
        downSeconds: Math.round(own.reduce((sum, { span }) => sum + span[1] - span[0], 0) / 1000),
        maintenanceSeconds: Math.round(own.reduce((sum, { span }) => sum + overlap(span, planned), 0) / 1000),
        measuredMinutes,
        daysMeasured: site.days,
        coverage: Math.floor((measuredMinutes / expectedMinutes) * 1000) / 10,
        partial: unmeasured > Math.max(UNMEASURED_MINUTES, expectedMinutes * UNMEASURED_SHARE),
      };
    }),
    incidents: outages.slice(0, LISTED_INCIDENTS).map(({ id, siteId, openedAt, closedAt, cause, span }) => ({
      id, site: names.get(siteId) ?? "", openedAt, closedAt, cause, downSeconds: Math.round((span[1] - span[0]) / 1000),
    })),
  };
}

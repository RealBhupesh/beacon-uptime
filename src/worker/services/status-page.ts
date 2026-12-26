import { InsightStore } from "../db/insight-store";
import { MaintenanceStore } from "../db/maintenance-store";
import { SettingsStore } from "../db/settings-store";
import { describeWindow, maintenanceEnd } from "../domain/maintenance";

const CACHE_MS = 15_000;
const UPCOMING_MS = 14 * 24 * 60 * 60_000;

type Status = "operational" | "degraded" | "outage" | "maintenance" | "unknown";
const STATUS: Record<string, Status> = { healthy: "operational", degraded: "degraded", down: "outage" };

// The page is public, so a crowd reloading it during an outage must not translate into database load.
let cached: { database: D1Database; at: number; page: Promise<object | null> } | null = null;

export function forgetStatusPage(): void {
  cached = null;
}

export function publicStatus(database: D1Database, now = new Date()): Promise<object | null> {
  if (cached && cached.database === database && now.getTime() - cached.at < CACHE_MS) return cached.page;
  const page = buildStatus(database, now);
  cached = { database, at: now.getTime(), page };
  page.catch(forgetStatusPage);
  return page;
}

async function buildStatus(database: D1Database, now: Date) {
  const settings = await new SettingsStore(database).statusPage();
  if (!settings.enabled) return null;
  const allWindows = await new MaintenanceStore(database).list();
  const { sites, windows, daily, incidents, notes } = await new InsightStore(database).published(now, allWindows);
  const nameOf = (id: number) => sites.find((site) => site.id === id)?.name ?? "";

  const publishedSites = sites.map((site) => {
    const days = daily.filter((entry) => entry.siteId === site.id).map(({ day, total, up }) => ({ day, total, up }));
    const total = days.reduce((sum, day) => sum + day.total, 0);
    return {
      name: site.name,
      status: maintenanceEnd(windows, site.id, now) ? ("maintenance" as const) : (STATUS[site.status] ?? "unknown"),
      uptime30d: total > 0 ? (100 * days.reduce((sum, day) => sum + day.up, 0)) / total : null,
      daily: days,
    };
  });
  const has = (status: Status) => publishedSites.some((site) => site.status === status);
  const overall: Status = (["outage", "degraded", "maintenance", "unknown"] as const).find(has) ?? "operational";

  return {
    title: settings.title,
    description: settings.description,
    updatedAt: now.toISOString(),
    overall: publishedSites.length === 0 ? "unknown" : overall,
    sites: publishedSites,
    incidents: incidents.map((incident) => ({
      site: nameOf(incident.siteId),
      openedAt: incident.openedAt,
      closedAt: incident.closedAt,
      updates: notes.filter((note) => note.incidentId === incident.id).map(({ body, createdAt }) => ({ body, createdAt })),
    })),
    maintenance: windows
      .map((window) => ({ window, ...describeWindow(window, now) }))
      .filter(({ activeUntil, nextStart }) => activeUntil || (nextStart && Date.parse(nextStart) - now.getTime() < UPCOMING_MS))
      .map(({ window, activeUntil, nextStart }) => ({
        name: window.name,
        sites: sites.filter((site) => window.allSites || window.siteIds.includes(site.id)).map((site) => site.name),
        activeUntil,
        startsAt: activeUntil ? null : nextStart,
        durationMinutes: window.durationMinutes,
      }))
      .sort((left, right) => (left.startsAt ?? "").localeCompare(right.startsAt ?? "")),
  };
}

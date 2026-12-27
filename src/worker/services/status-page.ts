import { AnnouncementStore } from "../db/announcement-store";
import { InsightStore } from "../db/insight-store";
import { MaintenanceStore } from "../db/maintenance-store";
import { SettingsStore } from "../db/settings-store";
import { isActive, type Announcement } from "../domain/announcements";
import { describeWindow, maintenanceEnd } from "../domain/maintenance";
import type { BadgeSubject, PublicStatus as Status } from "../domain/status-badge";
import { feedTime, stableUuid, type FeedEntry, type StatusFeed } from "../domain/status-feed";

const CACHE_MS = 15_000;
const UPCOMING_MS = 14 * 24 * 60 * 60_000;
const HISTORY_MS = 14 * 24 * 60 * 60_000;
const SEVERITIES: Array<Announcement["severity"]> = ["outage", "warning", "info"];

const STATUS: Record<string, Status> = { healthy: "operational", degraded: "degraded", down: "outage" };

// The page is public, so a crowd reloading it during an outage must not translate into database load.
let cached: { database: D1Database; at: number; page: Promise<StatusSnapshot | null> } | null = null;

/** Everything public, from one set of queries. null while the page is not published. */
export interface StatusSnapshot {
  page: object;
  feed: StatusFeed;
  overall: BadgeSubject;
  /** By public key, never by internal id. */
  sites: Map<string, BadgeSubject>;
}

export function forgetStatusPage(): void {
  cached = null;
}

export function publicStatus(database: D1Database, now = new Date()): Promise<StatusSnapshot | null> {
  if (cached && cached.database === database && now.getTime() - cached.at < CACHE_MS) return cached.page;
  const page = buildStatus(database, now);
  cached = { database, at: now.getTime(), page };
  page.catch(forgetStatusPage);
  return page;
}

async function buildStatus(database: D1Database, now: Date): Promise<StatusSnapshot | null> {
  const store = new SettingsStore(database);
  const settings = await store.statusPage();
  if (!settings.enabled) return null;
  const [allWindows, announcements, savedAt] = await Promise.all([
    new MaintenanceStore(database).list(),
    new AnnouncementStore(database).list(new Date(now.getTime() - HISTORY_MS).toISOString()),
    store.statusPageSavedAt(),
  ]);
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
  const current = announcements
    .filter((entry) => isActive(entry, now))
    .sort((left, right) => SEVERITIES.indexOf(left.severity) - SEVERITIES.indexOf(right.severity));
  // Only an announced outage changes the headline; checks cannot see it, so it outranks what they say.
  const overall: Status =
    current.some((entry) => entry.severity === "outage") ? "outage"
    : publishedSites.length === 0 ? "unknown"
    : ((["outage", "degraded", "maintenance", "unknown"] as const).find(has) ?? "operational");

  const page = {
    title: settings.title,
    description: settings.description,
    updatedAt: now.toISOString(),
    overall,
    announcements: current.map(({ name, body, severity, endsAt, createdAt, updatedAt }) => ({ name, body, severity, endsAt, createdAt, updatedAt })),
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

  const entries = await Promise.all([
    ...announcements.map((entry) => announcementEntry(entry, now)),
    ...incidents.map((incident) => {
      const site = sites.find(({ id }) => id === incident.siteId);
      return incidentEntry(incident, site?.name ?? "", site?.key ?? "", notes.filter((note) => note.incidentId === incident.id));
    }),
  ]);
  entries.sort((left, right) => right.updated.localeCompare(left.updated));
  const measured = publishedSites.map((site) => site.uptime30d).filter((uptime) => uptime !== null);

  return {
    page,
    feed: {
      title: settings.title,
      description: settings.description,
      updated: latest(savedAt ?? entries[0]?.updated ?? now.toISOString(), entries[0]?.updated),
      entries,
    },
    overall: {
      label: settings.title,
      status: overall,
      uptime30d: measured.length > 0 ? measured.reduce((sum, uptime) => sum + uptime, 0) / measured.length : null,
    },
    sites: new Map(
      sites.flatMap(({ key }, index) => {
        const { name, status, uptime30d } = publishedSites[index];
        return key ? [[key, { label: name, status, uptime30d }] as const] : [];
      }),
    ),
  };
}

/** The last of some ISO times. */
function latest(first: string, ...others: Array<string | null | undefined>): string {
  return others.reduce<string>((last, time) => (time && time > last ? time : last), first);
}

function announcementEntry(entry: Announcement, now: Date): FeedEntry {
  const ended = isActive(entry, now) ? null : entry.endsAt;
  return {
    uuid: entry.uid,
    title: entry.name,
    category: entry.severity,
    published: entry.createdAt,
    // Reaching the planned end changes the entry too, without anyone editing it.
    updated: latest(entry.updatedAt, ended),
    paragraphs: [entry.body, ...(ended ? [`Ended ${feedTime(ended)}.`] : [])],
  };
}

async function incidentEntry(
  incident: { id: number; openedAt: string; closedAt: string | null },
  siteName: string,
  siteKey: string,
  notes: Array<{ body: string; createdAt: string }>,
): Promise<FeedEntry> {
  return {
    uuid: await stableUuid(`beacon-incident:${siteKey}:${incident.id}`),
    title: `${siteName}: ${incident.closedAt ? "outage resolved" : "outage"}`,
    category: "incident",
    published: incident.openedAt,
    updated: latest(incident.openedAt, incident.closedAt, ...notes.map((note) => note.createdAt)),
    paragraphs: [
      `Started ${feedTime(incident.openedAt)}.${incident.closedAt ? ` Resolved ${feedTime(incident.closedAt)}.` : " Not resolved yet."}`,
      ...notes.map((note) => `${feedTime(note.createdAt)}: ${note.body}`),
    ],
  };
}

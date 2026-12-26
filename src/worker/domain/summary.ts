import { latestStart } from "./schedule";
import type { AlertSettings } from "./settings";

const DAY = 24 * 60 * 60_000;

export interface WeeklySite {
  name: string;
  uptime: number | null;
  latencyMs: number | null;
  incidents: number;
  downSeconds: number;
}

/** When the current summary was due, or null if none is. A long outage of Beacon skips it instead of sending it days late. */
export function summaryDue(settings: AlertSettings & { updatedAt: string | null }, lastSentAt: string | null, now: Date): Date | null {
  const { summary } = settings;
  if (!summary.enabled) return null;
  // 7 January 2024 was a Sunday, which makes the weekday an offset from it.
  const startLocal = `2024-01-${String(7 + summary.weekday).padStart(2, "0")}T${String(summary.hour).padStart(2, "0")}:00`;
  const due = latestStart({ startLocal, timeZone: summary.timeZone, repeat: "weekly" }, now);
  if (!due || now.getTime() - due.getTime() > DAY) return null;
  if (settings.updatedAt && due.toISOString() < settings.updatedAt) return null;
  return lastSentAt && lastSentAt >= due.toISOString() ? null : due;
}

export function roughDuration(seconds: number): string {
  if (seconds < 60) return "under a minute";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return minutes % 60 ? `${hours} h ${minutes % 60} min` : `${hours} h`;
  return `${Math.round(hours / 24)} days`;
}

export function summaryText(sites: WeeklySite[], missedJobs: number, from: string, to: string): string {
  const lines = sites.map((site) => {
    if (site.uptime === null) return `${site.name}: no checks ran`;
    // Never rounds an imperfect week up to 100.
    const parts = [`${(Math.floor(site.uptime * 100) / 100).toFixed(2)}% up`];
    parts.push(site.incidents ? `${site.incidents} incident${site.incidents === 1 ? "" : "s"}, ${roughDuration(site.downSeconds)} down` : "no incidents");
    return `${site.name}: ${parts.join(", ")}`;
  });
  const slowest = sites
    .filter((site) => site.latencyMs !== null)
    .sort((left, right) => right.latencyMs! - left.latencyMs!)
    .slice(0, 3)
    .map((site) => `${site.name} ${site.latencyMs} ms`);
  return [
    `${from} to ${to}`,
    ...(lines.length ? lines : ["No sites are being monitored."]),
    ...(slowest.length > 1 ? [`Slowest on average: ${slowest.join(", ")}`] : []),
    ...(missedJobs ? [`Missed or failed jobs: ${missedJobs}`] : []),
  ].join("\n");
}

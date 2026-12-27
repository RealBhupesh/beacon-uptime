/** Shared with the client, so what is downloaded is exactly what is shown. */
export interface ReportPeriod {
  /** First and last UTC day, both included. */
  from: string;
  to: string;
}

export interface SiteReport {
  id: number;
  name: string;
  enabled: boolean;
  target: number;
  /** Percent, rounded down to three decimals. null when nothing was measured. */
  uptime: number | null;
  targetMet: boolean | null;
  averageMs: number | null;
  /** Incidents that were open at any time in the period. */
  incidents: number;
  /** Time with an open incident, including the part that fell into planned maintenance. */
  downSeconds: number;
  maintenanceSeconds: number;
  budgetMinutes: number | null;
  /** Negative once the budget is overspent. */
  budgetLeftMinutes: number | null;
  measuredMinutes: number;
  daysMeasured: number;
  /** Share of the elapsed period that was measured, in percent and rounded down. */
  coverage: number;
  partial: boolean;
}

export interface ReportIncident {
  id: number;
  site: string;
  openedAt: string;
  closedAt: string | null;
  cause: string;
  /** Only the part inside the period. */
  downSeconds: number;
}

export interface UptimeReport extends ReportPeriod {
  generatedAt: string;
  days: number;
  /** The last day is still running. */
  unfinished: boolean;
  sites: SiteReport[];
  /** The latest ones; the count per site is always complete. */
  incidents: ReportIncident[];
}

export type Preset = "this-month" | "last-month" | "30-days" | "90-days";

const DAY = 24 * 60 * 60_000;
export const utcDay = (at: Date | number) => new Date(at).toISOString().slice(0, 10);

export function presetPeriod(preset: Preset, now: Date): ReportPeriod {
  const year = now.getUTCFullYear();
  const month = now.getUTCMonth();
  if (preset === "last-month") return { from: utcDay(Date.UTC(year, month - 1, 1)), to: utcDay(Date.UTC(year, month, 0)) };
  if (preset === "this-month") return { from: utcDay(Date.UTC(year, month, 1)), to: utcDay(now) };
  return { from: utcDay(now.getTime() - ((preset === "30-days" ? 30 : 90) - 1) * DAY), to: utcDay(now) };
}

const floorTo = (value: number, decimals: number) => {
  const factor = 10 ** decimals;
  // The tiny allowance undoes binary noise such as 43.199999999999996 and is far below one failed minute.
  return Math.floor(value * factor + 1e-6) / factor;
};

/** Everything that depends on the target. `total` and `up` are minutes added up over all checks of a site; whole numbers
    throughout, so 99.9% of 1,000 allows exactly one failure. */
export function judgeUptime(input: { total: number; up: number; target: number; measuredMinutes: number }) {
  const { total, up, target, measuredMinutes } = input;
  if (total === 0) return { uptime: null, targetMet: null, budgetMinutes: null, budgetLeftMinutes: null };
  const allowed = 100_000 - Math.round(target * 1000);
  const failed = total - up;
  const budget = (measuredMinutes * allowed) / 100_000;
  return {
    uptime: Math.floor((up * 100_000) / total) / 1000,
    targetMet: failed * 100_000 <= allowed * total,
    budgetMinutes: floorTo(budget, 1),
    // Rounded down as well: never promises time that is not there, and stays negative when overspent.
    budgetLeftMinutes: floorTo(budget - (measuredMinutes * failed) / total, 1),
  };
}

/** Spreadsheets run text that starts like a formula, and anyone who can name a site could plant one. */
function csvText(value: string): string {
  const safe = /^\s*[=+\-@\uFF0B\uFF0D\uFF1D\uFF20]|^[\t\r\n]/.test(value) ? `'${value}` : value;
  return `"${safe.replaceAll('"', '""')}"`;
}

const csvNumber = (value: number | null, decimals = 0) => (value === null ? "" : value.toFixed(decimals));

export function reportCsv(report: UptimeReport): string {
  const header = [
    "Site", "From (UTC)", "To (UTC)", "Uptime %", "Target %", "Target met", "Average response ms", "Incidents", "Downtime minutes",
    "Downtime during maintenance minutes", "Error budget minutes", "Error budget left minutes", "Measured time %", "Days with data", "Days in period",
  ];
  const rows = report.sites.map((site) => [
    csvText(site.name),
    report.from,
    report.to,
    csvNumber(site.uptime, 3),
    String(site.target),
    site.targetMet === null ? "" : site.targetMet ? "yes" : "no",
    csvNumber(site.averageMs),
    csvNumber(site.incidents),
    csvNumber(site.downSeconds / 60, 1),
    csvNumber(site.maintenanceSeconds / 60, 1),
    csvNumber(site.budgetMinutes, 1),
    csvNumber(site.budgetLeftMinutes, 1),
    csvNumber(site.coverage, 1),
    csvNumber(site.daysMeasured),
    csvNumber(report.days),
  ]);
  // The byte order mark makes Excel read accented names correctly.
  return `\uFEFF${[header.map(csvText), ...rows].map((row) => row.join(",")).join("\r\n")}\r\n`;
}

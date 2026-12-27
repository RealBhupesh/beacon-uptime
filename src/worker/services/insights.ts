import { InsightStore } from "../db/insight-store";
import { MaintenanceStore } from "../db/maintenance-store";
import { SettingsStore } from "../db/settings-store";
import { judgeSlowdown, median, recentWindow } from "../domain/slowdown";
import { roughDuration, summaryDue, summaryText } from "../domain/summary";
import { DomainWatcher } from "./domain-watcher";

const DOMAINS_PER_RUN = 3;

/** One item failing must not keep the others from being looked at. */
async function each<T>(stage: string, items: T[], task: (item: T) => Promise<void>): Promise<void> {
  for (const item of items) {
    try {
      await task(item);
    } catch (error) {
      console.error("Scheduled item failed", { stage, error: String(error) });
    }
  }
}

export async function sendReminders(database: D1Database, now: Date): Promise<void> {
  const { reminderMinutes } = await new SettingsStore(database).alerts();
  if (reminderMinutes === 0) return;
  const store = new InsightStore(database);
  const before = new Date(now.getTime() - reminderMinutes * 60_000).toISOString();
  const due = await store.dueReminders(before);
  if (due.length === 0) return;
  const quieted = await new MaintenanceStore(database).siteIdsAt(now);
  await each("reminders", due.filter((incident) => !quieted.has(incident.siteId)), (incident) =>
    store.remind(incident, before, {
      kind: "reminder",
      name: incident.name,
      url: incident.url,
      message: `Down for ${roughDuration((now.getTime() - Date.parse(incident.openedAt)) / 1000)}. ${incident.message}\nAcknowledge the incident in Beacon to stop these reminders.`,
      occurredAt: now.toISOString(),
    }),
  );
}

export async function detectSlowdowns(database: D1Database, now: Date): Promise<void> {
  const store = new InsightStore(database);
  await store.clearIneligibleSlowSites();
  const quieted = await new MaintenanceStore(database).siteIdsAt(now);
  await each("slowdowns", (await store.slowCandidates(now)).filter((site) => !quieted.has(site.siteId)), async (site) => {
    const recent = await store.recentLatencies(site.checkId, now, site.intervalMinutes, recentWindow(site.intervalMinutes));
    const slow = judgeSlowdown({ ...site, recent, slow: site.slowSince !== null });
    if (slow === null) return;
    const current = Math.round(median(recent));
    const normal = Math.round(site.normalMs);
    await store.setSlow(site.siteId, slow, {
      kind: slow ? "slow" : "recovery",
      name: site.name,
      url: site.url,
      message: slow
        ? `The site is up but answers in ${current} ms. Its normal over the past week is ${normal} ms.`
        : `Response time is back to normal at ${current} ms.`,
      occurredAt: now.toISOString(),
    });
  });
}

export async function watchDomains(database: D1Database, now: Date, watcher = new DomainWatcher()): Promise<void> {
  const store = new InsightStore(database);
  const due = await store.dueDomains(now);
  if (due.length === 0) return;
  const quieted = await new MaintenanceStore(database).siteIdsAt(now);
  // Left untouched during maintenance, so a planned change is noticed and reported right after it.
  await each("domains", due.filter((row) => !quieted.has(row.siteId)).slice(0, DOMAINS_PER_RUN), async (row) => {
    const { state, alerts } = await watcher.inspect(row, now);
    await store.saveDomain(state, alerts);
  });
}

export async function sendWeeklySummary(database: D1Database, now: Date): Promise<void> {
  const settings = await new SettingsStore(database).alerts();
  if (!settings.summary.enabled) return;
  const store = new InsightStore(database);
  const due = summaryDue(settings, await store.lastSummaryAt(), now);
  if (!due) return;
  const to = `${due.toISOString().slice(0, 10)}T00:00:00.000Z`;
  const from = new Date(Date.parse(to) - 7 * 24 * 60 * 60_000).toISOString();
  const { sites, missedJobs } = await store.weekly(from, to);
  const lastDay = new Date(Date.parse(to) - 1).toISOString().slice(0, 10);
  await store.sendSummary(due.toISOString(), {
    kind: "summary",
    name: "Beacon",
    url: null,
    message: summaryText(sites, missedJobs, from.slice(0, 10), lastDay),
    occurredAt: now.toISOString(),
  });
}

import { format } from "date-fns";
import type { SiteDetailData } from "../lib/api";
import { formatUptime } from "../lib/format";

const DAYS = 30;

/** Days are UTC buckets, matching how the Worker aggregates them. */
export function DailyBars({ daily }: { daily: SiteDetailData["daily"] }) {
  const byDay = new Map(daily.map((entry) => [entry.day, entry]));
  const today = new Date();
  const days = Array.from({ length: DAYS }, (_, index) => {
    const date = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate() - (DAYS - 1 - index)));
    const day = date.toISOString().slice(0, 10);
    const entry = byDay.get(day);
    const uptime = entry && entry.total > 0 ? (entry.up / entry.total) * 100 : null;
    const label = format(new Date(`${day}T00:00:00`), "MMM d");
    return {
      day,
      state: uptime === null ? "none" : uptime === 100 ? "full" : uptime >= 99 ? "partial" : "outage",
      title: uptime === null ? `${label}: no data` : `${label}: ${formatUptime(uptime)}% of ${entry!.total} checks passed`,
    };
  });
  return (
    <ol className="daily-bars">
      {days.map((day) => <li key={day.day} className={`daily-${day.state}`} title={day.title}><span className="sr-only">{day.title}</span></li>)}
    </ol>
  );
}

export function DailyLegend() {
  return (
    <div className="daily-legend">
      <span><i className="daily-full" /> 100%</span>
      <span><i className="daily-partial" /> 99% or more</span>
      <span><i className="daily-outage" /> Below 99%</span>
      <span><i className="daily-none" /> No data</span>
    </div>
  );
}

export function DailyUptime({ daily }: { daily: SiteDetailData["daily"] }) {
  return (
    <section className="history-panel daily-panel">
      <div className="panel-heading"><div><p className="eyebrow">Last 30 days</p><h2>Daily availability</h2></div></div>
      <DailyBars daily={daily} />
      <DailyLegend />
    </section>
  );
}

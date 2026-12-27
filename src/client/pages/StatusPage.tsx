import { useQuery } from "@tanstack/react-query";
import { format, formatDistanceStrict } from "date-fns";
import { CircleAlert, CircleCheck, CircleDashed, Gauge, Rss, Wrench } from "lucide-react";
import { useEffect } from "react";
import { DailyBars, DailyLegend } from "../components/DailyUptime";
import { severities } from "../lib/announcements";
import { api, ApiError, type PublicStatus, type StatusPageData } from "../lib/api";
import { formatSeconds, formatUptime } from "../lib/format";

const states = {
  operational: { label: "Operational", headline: "All systems operational", tone: "healthy", icon: CircleCheck },
  degraded: { label: "Degraded", headline: "Some systems are degraded", tone: "degraded", icon: Gauge },
  outage: { label: "Outage", headline: "Some systems are down", tone: "down", icon: CircleAlert },
  maintenance: { label: "Maintenance", headline: "Maintenance in progress", tone: "maintenance", icon: Wrench },
  unknown: { label: "No data yet", headline: "Status is not known yet", tone: "unknown", icon: CircleDashed },
} satisfies Record<PublicStatus, object>;

const moment = (value: string) => format(new Date(value), "MMM d, HH:mm");

export function StatusPage() {
  const status = useQuery({ queryKey: ["public-status"], queryFn: () => api<StatusPageData>("/api/status"), refetchInterval: 60_000 });
  const data = status.data;
  useEffect(() => {
    if (data) document.title = data.title;
  }, [data]);

  if (status.isPending) return <div className="page-loading" role="status">Loading status...</div>;
  if (!data) {
    const missing = status.error instanceof ApiError && status.error.status === 404;
    return (
      <div className="page-message" role="alert">
        <h1>{missing ? "Nothing here." : "Status is unavailable."}</h1>
        <p>{missing ? "This status page is not published." : "Please try again in a moment."}</p>
      </div>
    );
  }
  const overall = states[data.overall];
  const Icon = overall.icon;
  const announcements = data.announcements ?? [];
  // Announced by hand: the list below may still show every site as operational.
  const headline = data.overall === "outage" && !data.sites.some((site) => site.status === "outage") ? "An outage is reported" : overall.headline;
  return (
    <main className="public-status">
      <link rel="alternate" type="application/atom+xml" title={data.title} href="/api/status/feed.xml" />
      <header>
        <h1>{data.title}</h1>
        {data.description && <p>{data.description}</p>}
      </header>
      {announcements.length > 0 && (
        <section className="announcements" aria-label="Announcements">
          {announcements.map((entry, index) => {
            const { label, tone, icon: Mark } = severities[entry.severity];
            return (
              <article key={index} className={`status-${tone}`}>
                <Mark size={20} aria-hidden="true" />
                <div>
                  <h2>{entry.name}</h2>
                  <p>{entry.body}</p>
                  <small>{label} · {moment(entry.createdAt)}{entry.updatedAt !== entry.createdAt && `, updated ${moment(entry.updatedAt)}`}{entry.endsAt && ` · until ${moment(entry.endsAt)}`}</small>
                </div>
              </article>
            );
          })}
        </section>
      )}
      <section className={`overall status-${overall.tone}`} role="status">
        <Icon size={24} />
        <strong>{headline}</strong>
        <time dateTime={data.updatedAt}>Updated {format(new Date(data.updatedAt), "HH:mm")}</time>
      </section>

      {data.maintenance.length > 0 && (
        <section className="history-panel status-section">
          <h2>Maintenance</h2>
          {data.maintenance.map((window, index) => (
            <article key={index}>
              <strong>{window.name}</strong>
              <p>{window.activeUntil ? `In progress until ${moment(window.activeUntil)}` : `${moment(window.startsAt!)} for ${formatSeconds(window.durationMinutes * 60)}`} · {window.sites.join(", ")}</p>
            </article>
          ))}
        </section>
      )}

      <section className="history-panel status-section">
        <h2>Uptime, last 30 days</h2>
        {data.sites.length === 0 && <p>No sites are listed yet.</p>}
        {data.sites.map((site) => {
          const { label, tone } = states[site.status];
          return (
            <article key={site.name}>
              <div className="status-row">
                <strong>{site.name}</strong>
                <span>{site.uptime30d === null ? "No data yet" : `${formatUptime(site.uptime30d)}%`}</span>
                <span className={`status-pill status-${tone}`}>{label}</span>
              </div>
              <DailyBars daily={site.daily} />
            </article>
          );
        })}
        {data.sites.length > 0 && <DailyLegend />}
      </section>

      <section className="history-panel status-section">
        <h2>Incidents, last 14 days</h2>
        {data.incidents.length === 0 && <p>No incidents.</p>}
        {data.incidents.map((incident, index) => (
          <article key={index}>
            <div className="status-row">
              <strong>{incident.site}</strong>
              <span className={`status-pill status-${incident.closedAt ? "healthy" : "down"}`}>{incident.closedAt ? "Resolved" : "Ongoing"}</span>
            </div>
            <p>{moment(incident.openedAt)}{incident.closedAt ? `, lasted ${formatDistanceStrict(new Date(incident.openedAt), new Date(incident.closedAt))}` : ""}</p>
            {incident.updates.map((update, position) => <p className="status-update" key={position}><time>{moment(update.createdAt)}</time>{update.body}</p>)}
          </article>
        ))}
      </section>
      <footer><a href="/api/status/feed.xml"><Rss size={14} aria-hidden="true" /> Follow updates in a feed reader</a></footer>
    </main>
  );
}

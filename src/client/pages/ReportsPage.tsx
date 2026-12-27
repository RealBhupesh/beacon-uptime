import { useQuery } from "@tanstack/react-query";
import { format } from "date-fns";
import { Download, Printer, TriangleAlert } from "lucide-react";
import { useEffect } from "react";
import { useSearchParams } from "react-router-dom";
import { WorkspaceHeader } from "../components/WorkspaceHeader";
import { presetPeriod, reportCsv, utcDay, type Preset, type SiteReport, type UptimeReport } from "../../worker/domain/report";
import { historyStart } from "../../worker/domain/retention";
import { api } from "../lib/api";
import { formatDuration } from "../lib/format";

const presets: Array<[Preset, string]> = [["this-month", "This month"], ["last-month", "Last month"], ["30-days", "Last 30 days"], ["90-days", "Last 90 days"]];
const DEFAULT: Preset = "30-days";

// Days are UTC buckets. Parsed as local midnight, so the calendar day never shifts with the reader's zone.
const dayLabel = (day: string) => format(new Date(`${day}T00:00:00`), "MMM d, yyyy");
const utcTime = (value: string) => `${dayLabel(value.slice(0, 10))}, ${value.slice(11, 16)}`;

/** The chosen period lives in the address, so a report can be bookmarked and shared. */
function usePeriod() {
  const [params, setParams] = useSearchParams();
  const now = new Date();
  const from = params.get("from");
  const to = params.get("to");
  if (from !== null && to !== null) return { choice: "custom" as const, period: { from, to }, setParams };
  const choice = presets.find(([key]) => key === params.get("period"))?.[0] ?? DEFAULT;
  return { choice, period: presetPeriod(choice, now), setParams };
}

function problemWith({ from, to }: { from: string; to: string }, earliest: string, today: string): string | null {
  if (!from || !to) return "Choose a first and a last day.";
  if (from > to) return "The first day must not be after the last day.";
  if (to > today) return "The last day must not be in the future. Days are in UTC.";
  if (from < earliest) return `Reports go back 13 months, to ${dayLabel(earliest)}.`;
  return null;
}

function saveCsv(report: UptimeReport) {
  const url = URL.createObjectURL(new Blob([reportCsv(report)], { type: "text/csv;charset=utf-8" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = `beacon-report-${report.from}-to-${report.to}.csv`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function ReportsPage({ onLogout }: { onLogout(): Promise<void> }) {
  const { choice, period, setParams } = usePeriod();
  const today = utcDay(new Date());
  const earliest = historyStart();
  const problem = choice === "custom" ? problemWith(period, earliest, today) : null;
  const report = useQuery({
    queryKey: ["report", period.from, period.to],
    queryFn: () => api<UptimeReport>(`/api/reports?${new URLSearchParams({ ...period })}`),
    enabled: problem === null,
  });
  const data = problem === null ? report.data : undefined;

  // Browsers suggest the page title as the name of a saved PDF.
  useEffect(() => {
    const title = document.title;
    if (data) document.title = `Beacon report ${data.from} to ${data.to}`;
    return () => { document.title = title; };
  }, [data]);

  return (
    <div className="app-shell report-page">
      <WorkspaceHeader onLogout={onLogout} />
      <main className="dashboard">
        <section className="dashboard-heading">
          <div>
            <p className="eyebrow">Reports</p>
            <h1>Kept promises.</h1>
            <p>Uptime, speed and incidents for any period in the last 13 months, measured against each site's target.</p>
          </div>
        </section>

        <section className="report-controls" aria-label="Report period">
          <label>Period<select value={choice} onChange={(event) => {
            const next = event.target.value;
            setParams(next === "custom" ? { ...period } : { period: next }, { replace: true });
          }}>
            {presets.map(([key, label]) => <option key={key} value={key}>{label}</option>)}
            <option value="custom">Custom range</option>
          </select></label>
          {choice === "custom" && (
            <>
              <label>First day<input type="date" min={earliest} max={today} value={period.from} onChange={(event) => setParams({ from: event.target.value, to: period.to }, { replace: true })} /></label>
              <label>Last day<input type="date" min={earliest} max={today} value={period.to} onChange={(event) => setParams({ from: period.from, to: event.target.value }, { replace: true })} /></label>
            </>
          )}
          <div className="report-actions">
            <button className="button button-secondary" disabled={!data} onClick={() => data && saveCsv(data)}><Download size={15} /> Download CSV</button>
            <button className="button button-secondary" disabled={!data} onClick={() => window.print()}><Printer size={15} /> Print or save as PDF</button>
          </div>
        </section>

        {problem && <p className="form-error" role="alert">{problem}</p>}
        {!problem && report.error && <p className="form-error" role="alert">{report.error.message}</p>}
        {!problem && report.isLoading && <p className="report-loading" role="status">Adding it up...</p>}
        {data && <Report report={data} />}
      </main>
    </div>
  );
}

function Report({ report }: { report: UptimeReport }) {
  const partial = report.sites.filter((site) => site.partial);
  const incidentCount = report.sites.reduce((sum, site) => sum + site.incidents, 0);
  return (
    <div className="panel-stack">
      {partial.length > 0 && (
        <section className="warning-strip" role="status">
          <TriangleAlert size={18} />
          <div>
            <strong>Not everything was measured</strong>
            <span>{partial.length === report.sites.length ? "Every site has" : `${partial.map((site) => site.name).join(", ")} ${partial.length === 1 ? "has" : "have"}`} gaps in this period. Their figures describe only the time shown under Measured.</span>
          </div>
        </section>
      )}

      <section className="history-panel">
        <div className="panel-heading">
          <div>
            <p className="eyebrow">Uptime report{report.unfinished ? ", today included so far" : ""}</p>
            <h2>{dayLabel(report.from)} to {dayLabel(report.to)}</h2>
          </div>
          <span>Days in UTC. Created {utcTime(report.generatedAt)}</span>
        </div>
        {report.sites.length === 0 ? <div className="compact-empty"><strong>No sites yet</strong><p>Add a site on the Overview page to start measuring.</p></div> : (
          // Explicit roles, because the narrow layout turns the rows into blocks and browsers would drop the table semantics.
          <table className="report-table" role="table">
            <thead role="rowgroup"><tr role="row">{["Site", "Uptime", "Target", "Error budget left", "Response", "Incidents", "Downtime", "Measured"].map((label) => <th key={label} role="columnheader" scope="col">{label}</th>)}</tr></thead>
            <tbody role="rowgroup">{report.sites.map((site) => <SiteRow key={site.id} site={site} days={report.days} />)}</tbody>
          </table>
        )}
      </section>

      {report.incidents.length > 0 && (
        <section className="history-panel">
          <div className="panel-heading">
            <div><p className="eyebrow">What happened</p><h2>Incidents</h2></div>
            {incidentCount > report.incidents.length && <span>Latest {report.incidents.length} of {incidentCount}</span>}
          </div>
          <table className="report-table report-incidents" role="table">
            <thead role="rowgroup"><tr role="row">{["Site", "Began (UTC)", "Ended (UTC)", "Downtime", "Cause"].map((label) => <th key={label} role="columnheader" scope="col">{label}</th>)}</tr></thead>
            <tbody role="rowgroup">
              {report.incidents.map((incident) => (
                <tr key={incident.id} role="row">
                  <th role="rowheader" scope="row">{incident.site}</th>
                  <td role="cell" data-label="Began (UTC)">{utcTime(incident.openedAt)}</td>
                  <td role="cell" data-label="Ended (UTC)">{incident.closedAt ? utcTime(incident.closedAt) : "Ongoing"}</td>
                  <td role="cell" data-label="Downtime">{formatDuration(incident.downSeconds)}</td>
                  <td role="cell" data-label="Cause">{incident.cause}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      )}

      <section className="history-panel report-notes">
        <h2>How to read this</h2>
        <ul>
          <li><strong>Uptime</strong> is the share of measured time that was up, averaged over all checks of a site, and is always rounded down. Planned maintenance is left out. Deleting a check removes its history.</li>
          <li><strong>Error budget</strong> is how much of the measured time may fail before the target is missed. It follows uptime, so if one of several checks fails, only its share is used.</li>
          <li><strong>Incidents</strong> are counted when they were open at any time in the period. <strong>Downtime</strong> is how long they were open within it, even if only one check failed. If an outage ran into planned maintenance, that part is included and shown separately, using the windows as they are set up now.</li>
          <li><strong>Measured</strong> is the share of the period covered by checks. Pauses, maintenance and the time before a site was added are not measured.</li>
        </ul>
      </section>
    </div>
  );
}

function SiteRow({ site, days }: { site: SiteReport; days: number }) {
  const left = site.budgetLeftMinutes;
  return (
    <tr role="row">
      <th role="rowheader" scope="row">{site.name}{!site.enabled && <span className="mode-chip">Paused</span>}</th>
      <td role="cell" data-label="Uptime">{site.uptime === null ? "No data" : <strong>{site.uptime.toFixed(3)}%</strong>}</td>
      <td role="cell" data-label="Target">
        {site.target}% {site.targetMet !== null && <span className={`status-pill status-${site.targetMet ? "healthy" : "down"}`}>{site.targetMet ? "Met" : "Missed"}</span>}
      </td>
      <td role="cell" data-label="Error budget left">
        {left === null ? "No data" : left < 0 ? <span className="report-over">{Math.abs(left).toFixed(1)} min over</span> : `${left.toFixed(1)} min`}
        {left !== null && <small>of {site.budgetMinutes!.toFixed(1)} min</small>}
      </td>
      <td role="cell" data-label="Response">{site.averageMs === null ? "No data" : `${site.averageMs} ms`}</td>
      <td role="cell" data-label="Incidents">{site.incidents}</td>
      <td role="cell" data-label="Downtime">
        {formatDuration(site.downSeconds)}
        {site.maintenanceSeconds > 0 && <small>{formatDuration(site.maintenanceSeconds)} in maintenance</small>}
      </td>
      <td role="cell" data-label="Measured">
        <span className={site.partial ? "report-partial" : ""}>{site.coverage}%</span>
        <small>{site.daysMeasured} of {days} {days === 1 ? "day" : "days"}</small>
      </td>
    </tr>
  );
}

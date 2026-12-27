import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { BellRing, Clock3, Gauge, Plus, Radio, ShieldCheck, TriangleAlert } from "lucide-react";
import { Link, useSearchParams } from "react-router-dom";
import { formatDistanceToNow } from "date-fns";
import { useState } from "react";
import { api, type DashboardData, type SiteInput } from "../lib/api";
import { formatUptime } from "../lib/format";
import { filterSites, intervalLabel, readFilter, siteLabels, writeFilter } from "../lib/site-filter";
import { DashboardFilters } from "../components/DashboardFilters";
import { SiteDialog } from "../components/SiteDialog";
import { SiteLabels } from "../components/SiteLabels";
import { Sparkline } from "../components/Sparkline";
import { StatusPill } from "../components/StatusPill";
import { WorkspaceHeader } from "../components/WorkspaceHeader";

interface DashboardPageProps {
  onLogout(): Promise<void>;
}

function systemProblems(system: DashboardData["system"]) {
  // Undelivered alerts are implied by the "alerts are off" notice below.
  const relevant = system.warnings.filter((warning) => system.emailConfigured || warning.kind !== "alert_delivery");
  const problems = relevant.map((warning) => ({ title: "Monitoring needs attention", detail: warning.message }));
  if (!system.schedulerHealthy) {
    problems.unshift({
      title: "Checks are not running",
      detail: system.lastRunAt
        ? `The last completed run was ${formatDistanceToNow(new Date(system.lastRunAt), { addSuffix: true })}. Statuses below may be out of date.`
        : "No scheduled run has completed yet. Right after a deployment this resolves within a few minutes.",
    });
  }
  if (system.lateHeartbeats.length > 0) {
    problems.push({
      title: system.lateHeartbeats.length === 1 ? "A job needs attention" : `${system.lateHeartbeats.length} jobs need attention`,
      detail: `Overdue or failed: ${system.lateHeartbeats.join(", ")}. See Heartbeats.`,
    });
  }
  if (!system.emailConfigured && system.alertChannels === 0) {
    problems.push({
      title: "Alerts are off",
      detail: "Add a channel such as Slack, Teams or Telegram on the Alerts page, or set RESEND_API_KEY, ALERT_EMAIL and ALERT_FROM on the Worker for email.",
    });
  }
  return problems;
}

export function DashboardPage({ onLogout }: DashboardPageProps) {
  const queryClient = useQueryClient();
  const [dialogOpen, setDialogOpen] = useState(false);
  const [params, setParams] = useSearchParams();
  const filter = readFilter(params);
  const dashboard = useQuery({
    queryKey: ["dashboard"],
    queryFn: () => api<DashboardData>("/api/dashboard"),
    refetchInterval: 30_000,
  });
  const createSite = useMutation({
    mutationFn: (input: SiteInput) => api("/api/sites", { method: "POST", body: JSON.stringify(input) }),
    onSuccess: async () => {
      setDialogOpen(false);
      await queryClient.invalidateQueries({ queryKey: ["dashboard"] });
    },
  });
  const toggleSite = useMutation({
    mutationFn: ({ id, enabled }: { id: number; enabled: boolean }) =>
      api(`/api/sites/${id}/enabled`, { method: "PATCH", body: JSON.stringify({ enabled }) }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["dashboard"] }),
  });

  const testAlert = useMutation({
    mutationFn: () => api<{ delivered: string[] }>("/api/notifications/test", { method: "POST" }),
  });

  const data = dashboard.data;
  const limit = data?.summary.limit ?? 10;
  const full = (data?.sites.length ?? 0) >= limit;
  const sites = data?.sites ?? [];
  const shown = filterSites(sites, filter);
  const everyMinute = sites.every((site) => (site.check_interval_minutes ?? 1) === 1);
  const problems = data ? systemProblems(data.system) : [];
  const actionError = toggleSite.error ?? testAlert.error;
  const openDialog = () => {
    createSite.reset();
    setDialogOpen(true);
  };

  return (
    <div className="app-shell">
      <WorkspaceHeader onLogout={onLogout}>
          {data && (
            <span className={`live-indicator ${data.system.schedulerHealthy ? "" : "live-stalled"}`}>
              <i /> {data.system.schedulerHealthy ? (everyMinute ? "Checking every minute" : "Checks running") : "Checks not running"}
            </span>
          )}
          <button className="icon-button" onClick={() => testAlert.mutate()} disabled={testAlert.isPending} aria-label="Send a test alert" title="Send a test alert"><BellRing size={17} /></button>
      </WorkspaceHeader>

      <main className="dashboard">
        <section className="dashboard-heading">
          <div>
            <p className="eyebrow">Workspace overview</p>
            <h1>Infrastructure,<br />clearly monitored.</h1>
            <p>Live availability, response time, and incidents across every endpoint in your watchlist.</p>
          </div>
          <button className="button button-primary" onClick={openDialog} disabled={full} title={full ? `The ${limit}-site limit is reached` : undefined}><Plus size={17} /> Add site</button>
        </section>

        {problems.map((problem) => (
          <section className="warning-strip" key={problem.detail} role="status">
            <TriangleAlert size={18} />
            <div><strong>{problem.title}</strong><span>{problem.detail}</span></div>
          </section>
        ))}
        {actionError && <p className="form-error action-message" role="alert">{actionError.message}</p>}
        {testAlert.isSuccess && <p className="test-result action-message" role="status">Test alert sent to {testAlert.data.delivered.join(", ")}.</p>}

        <section className="metric-grid" aria-label="Monitoring summary">
          <article className="metric-card metric-card-primary"><Radio /><span>Total sites</span><strong>{data?.summary.total ?? "—"}</strong><small>of {limit} available</small></article>
          <article className="metric-card"><ShieldCheck /><span>Operational</span><strong>{data?.summary.healthy ?? "—"}</strong><small>every enabled check healthy</small></article>
          <article className="metric-card"><Gauge /><span>Avg. latency</span><strong>{data?.summary.averageLatency ?? "—"}<em>ms</em></strong><small>latest observations</small></article>
          <article className={`metric-card ${data?.summary.activeIncidents ? "metric-card-alert" : ""}`}><Clock3 /><span>Active incidents</span><strong>{data?.summary.activeIncidents ?? "—"}</strong><small>{data?.summary.activeIncidents ? "needs attention" : "all clear"}</small></article>
        </section>

        <section className="monitor-section">
          <div className="section-heading">
            <div><p className="eyebrow">Watchlist</p><h2>Your sites</h2></div>
            <span>{data?.sites.length ?? 0} / {limit} configured</span>
          </div>

          {dashboard.isLoading && <div className="empty-state">Listening for signals...</div>}
          {dashboard.error && !data && <div className="empty-state error-state" role="alert">{dashboard.error.message}</div>}
          {dashboard.error && data && <p className="form-error action-message" role="alert">Could not refresh: {dashboard.error.message}</p>}
          {data?.sites.length === 0 && (
            <div className="empty-state">
              <Radio size={30} />
              <h3>No signals yet</h3>
              <p>Add a site and Beacon will check it immediately, discover its public surface, then watch every enabled endpoint.</p>
              <button className="button button-primary" onClick={openDialog}>Add first site</button>
            </div>
          )}

          {sites.length > 0 && <DashboardFilters sites={sites} shown={shown} filter={filter} onChange={(next) => setParams(writeFilter(next), { replace: true })} />}
          {sites.length > 0 && shown.length === 0 && (
            <div className="empty-state">
              <h3>No sites match</h3>
              <p>None of your sites fit this search and these filters.</p>
              <Link className="button button-secondary" to="/" replace>Show all sites</Link>
            </div>
          )}

          <div className="monitor-grid">
            {shown.map((site) => (
              <article className={`monitor-card ${site.enabled && site.current_status === "down" ? "monitor-down" : ""}`} key={site.id}>
                <div className="monitor-card-head">
                  <StatusPill status={site.current_status} enabled={Boolean(site.enabled)} maintenance={Boolean(site.maintenance_until)} />
                  {Boolean(site.enabled) && site.slow_since && <span className="status-pill status-degraded">Slow</span>}
                  <button
                    className={`toggle ${site.enabled ? "toggle-on" : ""}`}
                    onClick={() => toggleSite.mutate({ id: site.id, enabled: !site.enabled })}
                    disabled={toggleSite.isPending}
                    role="switch"
                    aria-checked={Boolean(site.enabled)}
                    aria-label={`Monitor ${site.name}`}
                  ><span /></button>
                </div>
                <Link to={`/monitors/${site.id}`} state={{ dashboard: params.toString() }} className="monitor-main">
                  <p className="monitor-host">{new URL(site.primary_url).hostname} · {site.check_count} {site.check_count === 1 ? "check" : "checks"}{(site.check_interval_minutes ?? 1) > 1 && `, ${intervalLabel(site.check_interval_minutes)}`}</p>
                  <h3>{site.name}</h3>
                  <SiteLabels labels={siteLabels(site.labels_json)} />
                  <Sparkline values={site.recent_latency} status={site.enabled ? site.current_status : "unknown"} />
                  <div className="monitor-stats">
                    <span><small>30-day uptime</small><strong>{site.uptime30d === null ? "—" : `${formatUptime(site.uptime30d)}%`}</strong></span>
                    <span><small>Avg. response</small><strong>{site.average_latency_ms === null ? "—" : `${site.average_latency_ms} ms`}</strong></span>
                  </div>
                  <footer>
                    <span>{site.last_checked_at ? `Checked ${formatDistanceToNow(new Date(site.last_checked_at), { addSuffix: true })}` : "Waiting for first check"}</span>
                    <span>View details →</span>
                  </footer>
                </Link>
              </article>
            ))}
          </div>
        </section>
      </main>

      {dialogOpen && (
        <SiteDialog
          busy={createSite.isPending}
          error={createSite.error?.message}
          onClose={() => setDialogOpen(false)}
          onSubmit={(input) => createSite.mutate(input)}
        />
      )}
    </div>
  );
}

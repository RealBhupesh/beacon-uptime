import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Activity,
  ArrowLeft,
  Braces,
  Compass,
  Footprints,
  Gauge,
  Pause,
  Play,
  Plug,
  Settings,
  ShieldAlert,
  Trash2,
  TriangleAlert,
  Turtle,
  Wrench,
} from "lucide-react";
import { Link, useLocation, useNavigate, useParams } from "react-router-dom";
import { format, formatDistanceToNow } from "date-fns";
import { useState } from "react";
import { api, type SiteDetailData } from "../lib/api";
import { formatUptime } from "../lib/format";
import { intervalLabel, siteLabels } from "../lib/site-filter";
import { SiteLabels } from "../components/SiteLabels";
import { ApiTestsTab } from "../components/ApiTestsTab";
import { DomainPanel } from "../components/DomainPanel";
import { DailyUptime } from "../components/DailyUptime";
import { EndpointTab } from "../components/EndpointTab";
import { EvidenceDialog } from "../components/EvidenceDialog";
import { IncidentsTab } from "../components/IncidentsTab";
import { JourneysTab } from "../components/JourneysTab";
import { LatencyChart } from "../components/LatencyChart";
import { PortsTab } from "../components/PortsTab";
import { SiteSettingsTab } from "../components/SiteSettingsTab";
import { StatusPill } from "../components/StatusPill";

type Tab = "overview" | "endpoints" | "api" | "ports" | "journeys" | "incidents" | "settings";

const tabs: Array<{ id: Tab; label: string; icon: typeof Activity }> = [
  { id: "overview", label: "Overview", icon: Activity },
  { id: "endpoints", label: "Endpoints", icon: Compass },
  { id: "api", label: "API Tests", icon: Braces },
  { id: "ports", label: "Ports", icon: Plug },
  { id: "journeys", label: "Journeys", icon: Footprints },
  { id: "incidents", label: "Incidents", icon: ShieldAlert },
  { id: "settings", label: "Settings", icon: Settings },
];

function parseSandboxHosts(value: string): string[] {
  try { return JSON.parse(value) as string[]; } catch { return []; }
}

function certificateSummary(site: SiteDetailData["site"]) {
  if (!site.primaryUrl.startsWith("https:")) return <><strong>Not used</strong><p>This site is monitored over plain HTTP.</p></>;
  if (site.certificateExpiresAt) {
    const expiresAt = new Date(site.certificateExpiresAt);
    const expired = expiresAt.getTime() < Date.now();
    return (
      <>
        <strong>{expired ? "Expired" : formatDistanceToNow(expiresAt)}</strong>
        <p>{expired ? "Expired" : "Expires"} {format(expiresAt, "PPP")}{site.certificateError ? `. Latest refresh failed: ${site.certificateError}` : ""}</p>
      </>
    );
  }
  if (site.certificateError) return <><strong>Not available</strong><p>{site.certificateError}</p></>;
  return <><strong>Pending</strong><p>The certificate is inspected within a few minutes.</p></>;
}

export function MonitorDetailPage() {
  const { id = "" } = useParams();
  const navigate = useNavigate();
  // Set by the dashboard, so that going back keeps its filters.
  const search = (useLocation().state as { dashboard?: string } | null)?.dashboard ?? "";
  const queryClient = useQueryClient();
  const [activeTab, setActiveTab] = useState<Tab>("overview");
  const [evidenceId, setEvidenceId] = useState<number | null>(null);
  const detail = useQuery({
    queryKey: ["site", id],
    queryFn: () => api<SiteDetailData>(`/api/sites/${id}`),
    refetchInterval: 30_000,
  });
  const toggle = useMutation({
    mutationFn: (enabled: boolean) =>
      api(`/api/sites/${id}/enabled`, { method: "PATCH", body: JSON.stringify({ enabled }) }),
    onSuccess: () => queryClient.invalidateQueries(),
  });
  const remove = useMutation({
    mutationFn: () => api(`/api/sites/${id}`, { method: "DELETE" }),
    onSuccess: async () => {
      await navigate("/");
      queryClient.removeQueries({ queryKey: ["site", id] });
      await queryClient.invalidateQueries({ queryKey: ["dashboard"] });
    },
  });

  if (detail.isLoading) return <div className="page-loading" role="status">Mapping the monitored surface…</div>;
  if (!detail.data) {
    return (
      <div className="page-message" role="alert">
        <h1>Site unavailable.</h1>
        <p>{detail.error?.message}</p>
        <Link className="button button-primary" to="/">Back to all sites</Link>
      </div>
    );
  }
  const { site, checks, discoveryCandidates, journeys, incidents, warnings, results, daily, maintenanceUntil, domain } = detail.data;
  const enabledChecks = checks.filter((check) => check.enabled);
  const healthyChecks = enabledChecks.filter((check) => check.currentStatus === "healthy").length;
  const primary = checks.find((check) => check.kind === "primary");
  const total = daily.reduce((sum, day) => sum + day.total, 0);
  const uptime = total > 0 ? (daily.reduce((sum, day) => sum + day.up, 0) / total) * 100 : null;
  const actionError = toggle.error ?? remove.error ?? detail.error;

  return (
    <div className="app-shell">
      <header className="topbar detail-topbar">
        <div className="brand-lockup"><span className="brand-mark"><ArrowLeft size={17} /></span><Link className="back-link" to={{ pathname: "/", search }}>All sites</Link></div>
        <nav className="topbar-nav" aria-label="Site sections">
          <span className="nav-active">{checks.length} {checks.length === 1 ? "check" : "checks"}</span>
          <span>{journeys.length} {journeys.length === 1 ? "journey" : "journeys"}</span>
        </nav>
        <StatusPill status={site.currentStatus} enabled={site.enabled} maintenance={Boolean(maintenanceUntil)} />
      </header>

      <main className="detail-page">
        <section className="detail-heading">
          <div>
            <p className="eyebrow">{new URL(site.primaryUrl).hostname}</p>
            <h1>{site.name}</h1>
            <a href={site.primaryUrl} target="_blank" rel="noreferrer">{site.primaryUrl}</a>
            <SiteLabels labels={siteLabels(site.labelsJson)} note={`Checked ${intervalLabel(site.checkIntervalMinutes)}`} />
          </div>
          <div className="detail-actions">
            <button className="button button-secondary" onClick={() => toggle.mutate(!site.enabled)} disabled={toggle.isPending}>
              {site.enabled ? <Pause size={16} /> : <Play size={16} />} {site.enabled ? "Pause site" : "Resume site"}
            </button>
            <button className="icon-button icon-danger" onClick={() => window.confirm("Delete this site and all monitoring history?") && remove.mutate()} disabled={remove.isPending} aria-label="Delete site"><Trash2 size={18} /></button>
          </div>
        </section>

        {actionError && <p className="form-error action-message" role="alert">{actionError.message}</p>}

        {maintenanceUntil && (
          <section className="warning-strip maintenance-strip" role="status"><Wrench size={18} /><div><strong>Maintenance in progress</strong><span>No outage alerts until {format(new Date(maintenanceUntil), "MMM d, HH:mm")}.</span></div></section>
        )}
        {site.slowSince && (
          <section className="warning-strip" role="status"><Turtle size={18} /><div><strong>Slower than usual</strong><span>The site is up, but has been well above its normal response time since {format(new Date(site.slowSince), "MMM d, HH:mm")}.</span></div></section>
        )}
        {warnings.length > 0 && (
          <section className="warning-strip">
            <TriangleAlert size={18} />
            <div><strong>Monitoring needs attention</strong><span>{warnings[0].message}</span></div>
            {warnings.length > 1 && <small>+{warnings.length - 1} more</small>}
          </section>
        )}

        <nav className="detail-tabs" aria-label="Site detail">
          {tabs.map((tab) => {
            const Icon = tab.icon;
            return <button key={tab.id} aria-current={activeTab === tab.id ? "page" : undefined} className={activeTab === tab.id ? "active" : ""} onClick={() => setActiveTab(tab.id)}><Icon size={15} /> {tab.label}</button>;
          })}
        </nav>

        <div className="tab-stage">
          {activeTab === "overview" && (
            <div className="overview-stack">
              <section className="overview-metrics">
                <article><span>Enabled checks</span><strong>{enabledChecks.length}</strong><small>{healthyChecks} healthy at last check</small></article>
                <article><span>30-day uptime</span><strong>{uptime === null ? "—" : <>{formatUptime(uptime)}<em>%</em></>}</strong><small>{total.toLocaleString()} minutes monitored across all checks</small></article>
                <article><span>Latest response</span><strong>{primary?.lastLatencyMs ?? "—"}<em>ms</em></strong><small>{primary?.name ?? "No result yet"}</small></article>
                <article><span>Open incidents</span><strong>{incidents.filter((incident) => !incident.closed_at).length}</strong><small>grouped at site level</small></article>
              </section>

              <section className="detail-grid">
                <LatencyChart checks={checks} results={results} />
                <article className="certificate-panel">
                  <p className="eyebrow">Transport security</p>
                  <h2>TLS certificate</h2>
                  <Gauge size={28} />
                  {certificateSummary(site)}
                </article>
              </section>

              <DailyUptime daily={daily} />
              <DomainPanel site={site} domain={domain} />

              <section className="history-panel">
                <div className="panel-heading"><div><p className="eyebrow">Observation log</p><h2>Recent signals</h2></div><span>Manual tests and maintenance are not counted</span></div>
                <div className="table-wrap"><table><thead><tr><th>Time</th><th>Check</th><th>Mode</th><th>Result</th><th>HTTP</th><th>Latency</th></tr></thead><tbody>
                  {results.slice(0, 50).map((result) => <tr key={result.id}><td>{format(new Date(result.checked_at), "MMM d, HH:mm:ss")}</td><td>{result.check_name}</td><td><span className="mode-chip">{result.maintenance ? "Maintenance" : result.manual ? "Manual" : "Scheduled"}</span></td><td><button className="link-button" onClick={() => setEvidenceId(result.id)} aria-label={`Details of ${result.check_name}: ${result.state}`}><span className={`text-${result.state === "healthy" ? "up" : result.state === "down" ? "down" : "warn"}`} title={result.message}>{result.state}</span></button></td><td>{result.status_code ?? "—"}</td><td>{result.latency_ms} ms</td></tr>)}
                </tbody></table></div>
                {results.length === 0 && <div className="compact-empty"><strong>No results yet</strong><p>The first scheduled check runs within a minute.</p></div>}
              </section>
            </div>
          )}
          {activeTab === "endpoints" && <EndpointTab siteId={site.id} checks={checks} candidates={discoveryCandidates} />}
          {activeTab === "api" && <ApiTestsTab siteId={site.id} checks={checks} />}
          {activeTab === "ports" && <PortsTab siteId={site.id} checks={checks} />}
          {activeTab === "journeys" && <JourneysTab siteId={site.id} journeys={journeys} sandboxHosts={parseSandboxHosts(site.sandboxHostsJson)} />}
          {activeTab === "incidents" && <IncidentsTab incidents={incidents} />}
          {activeTab === "settings" && <SiteSettingsTab site={site} />}
        </div>
        {evidenceId !== null && <EvidenceDialog siteId={site.id} resultId={evidenceId} onClose={() => setEvidenceId(null)} />}
      </main>
    </div>
  );
}

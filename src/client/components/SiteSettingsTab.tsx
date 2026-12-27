import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Save } from "lucide-react";
import { useState, type FormEvent } from "react";
import { REGIONS } from "../../worker/domain/regions";
import { api, type DashboardData, type SiteDetailData } from "../lib/api";
import { parseLabels, siteLabels } from "../lib/site-filter";
import { OrganizeFields } from "./OrganizeFields";

const SLOWDOWNS = [[0, "Never"], [2, "2× its normal"], [3, "3× its normal"], [5, "5× its normal"], [10, "10× its normal"]] as const;
const MAX_REGIONS = 3;

interface SiteSettingsTabProps {
  site: SiteDetailData["site"];
}

export function SiteSettingsTab({ site }: SiteSettingsTabProps) {
  const queryClient = useQueryClient();
  const [name, setName] = useState(site.name);
  const [primaryUrl, setPrimaryUrl] = useState(site.primaryUrl);
  const [certificateWarningDays, setCertificateWarningDays] = useState(site.certificateWarningDays);
  const [sandboxHosts, setSandboxHosts] = useState(() => {
    try { return (JSON.parse(site.sandboxHostsJson) as string[]).join(", "); } catch { return ""; }
  });
  const [discoveryEnabled, setDiscoveryEnabled] = useState(site.discoveryEnabled);
  const [slowFactor, setSlowFactor] = useState(site.slowFactor ?? 3);
  const [domainMonitoring, setDomainMonitoring] = useState(site.domainMonitoring ?? true);
  const [dnsAddresses, setDnsAddresses] = useState(site.dnsAddresses ?? false);
  const [regions, setRegions] = useState(() => JSON.parse(site.regionsJson ?? "[]") as string[]);
  const [labels, setLabels] = useState(() => siteLabels(site.labelsJson).join(", "));
  const [checkIntervalMinutes, setCheckIntervalMinutes] = useState(site.checkIntervalMinutes ?? 1);
  const [uptimeTarget, setUptimeTarget] = useState(String(site.uptimeTarget ?? 99.9));
  const dashboard = useQuery({ queryKey: ["dashboard"], queryFn: () => api<DashboardData>("/api/dashboard") });
  const save = useMutation({
    mutationFn: () =>
      api(`/api/sites/${site.id}`, {
        method: "PUT",
        body: JSON.stringify({
          name,
          primaryUrl,
          certificateWarningDays,
          sandboxHosts: sandboxHosts.split(",").map((host) => host.trim()).filter(Boolean),
          discoveryEnabled,
          slowFactor,
          domainMonitoring,
          dnsAddresses,
          regions,
          labels: parseLabels(labels),
          checkIntervalMinutes,
          uptimeTarget: Number(uptimeTarget),
        }),
      }),
    onSuccess: () => queryClient.invalidateQueries(),
  });

  function submit(event: FormEvent) {
    event.preventDefault();
    save.mutate();
  }

  return (
    <div className="settings-grid">
      <form className="builder-panel" onSubmit={submit}>
        <p className="eyebrow">Site configuration</p>
        <h2>Control the boundary.</h2>
        <label>Site name<input required maxLength={80} value={name} onChange={(event) => setName(event.target.value)} /></label>
        <label>Primary URL<input required type="url" value={primaryUrl} onChange={(event) => setPrimaryUrl(event.target.value)} /></label>
        <OrganizeFields labels={labels} interval={checkIntervalMinutes} onLabels={setLabels} onInterval={setCheckIntervalMinutes} />
        <label>TLS warning threshold<div className="input-suffix"><input type="number" min={1} max={90} value={certificateWarningDays} onChange={(event) => setCertificateWarningDays(Number(event.target.value))} /><span>days</span></div></label>
        <label>Sandbox hosts <span>comma separated</span><textarea rows={4} value={sandboxHosts} onChange={(event) => setSandboxHosts(event.target.value)} placeholder="sandbox.example.com, api-test.example.com" /></label>
        <label className="check-line"><input type="checkbox" checked={discoveryEnabled} onChange={(event) => setDiscoveryEnabled(event.target.checked)} /><span><strong>Public discovery enabled</strong><small>Reruns remain read-only and same-origin.</small></span></label>
        <label>Uptime target <span>used in reports</span><div className="input-suffix"><input required type="number" min={50} max={100} step={0.001} value={uptimeTarget} onChange={(event) => setUptimeTarget(event.target.value)} /><span>%</span></div></label>
        <label>Report the site as slow at<select value={slowFactor} onChange={(event) => setSlowFactor(Number(event.target.value))}>
          {!SLOWDOWNS.some(([factor]) => factor === slowFactor) && <option value={slowFactor}>{slowFactor}× its normal</option>}
          {SLOWDOWNS.map(([factor, label]) => <option key={factor} value={factor}>{label}</option>)}
        </select></label>
        <label className="check-line"><input type="checkbox" checked={domainMonitoring} onChange={(event) => setDomainMonitoring(event.target.checked)} /><span><strong>Watch the domain</strong><small>Warns before the registration expires and when name server, mail or alias records change.</small></span></label>
        {domainMonitoring && <label className="check-line"><input type="checkbox" checked={dnsAddresses} onChange={(event) => setDnsAddresses(event.target.checked)} /><span><strong>Also watch IP addresses</strong><small>Leave this off behind a CDN or load balancer, where addresses change all the time.</small></span></label>}
        {dashboard.data?.system.regionsAvailable && (
          <fieldset className="option-list">
            <legend>Confirm outages from</legend>
            {Object.entries(REGIONS).map(([code, label]) => (
              <label className="option" key={code}><input type="checkbox" checked={regions.includes(code)} disabled={!regions.includes(code) && regions.length >= MAX_REGIONS} onChange={(event) => setRegions(event.target.checked ? [...regions, code] : regions.filter((entry) => entry !== code))} />{label}</label>
            ))}
            <p className="panel-copy">Up to {MAX_REGIONS}. If one of them still reaches the site, it counts as degraded and no outage alert is sent.</p>
          </fieldset>
        )}
        {save.error && <p className="form-error" role="alert">{save.error.message}</p>}
        {save.isSuccess && <p className="test-result" role="status">Configuration saved.</p>}
        <button className="button button-primary" disabled={save.isPending}><Save size={15} /> Save configuration</button>
      </form>
      <aside className="policy-panel">
        <p className="eyebrow">Safety policy</p>
        <h3>Production remains read-only.</h3>
        <p>Only manually created checks may use mutating methods. Browser journeys and checkout probes must stay on the sandbox hosts listed here.</p>
        <dl><div><dt>Automatic methods</dt><dd>GET · HEAD · OPTIONS</dd></div><div><dt>Response limit</dt><dd>First 1 MB</dd></div><div><dt>Request timeout</dt><dd>10 seconds</dd></div><div><dt>Raw retention</dt><dd>30 days</dd></div><div><dt>Report history</dt><dd>13 months</dd></div></dl>
      </aside>
    </div>
  );
}


import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Save } from "lucide-react";
import { useState, type FormEvent } from "react";
import { api, type SiteDetailData } from "../lib/api";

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
        <label>TLS warning threshold<div className="input-suffix"><input type="number" min={1} max={90} value={certificateWarningDays} onChange={(event) => setCertificateWarningDays(Number(event.target.value))} /><span>days</span></div></label>
        <label>Sandbox hosts <span>comma separated</span><textarea rows={4} value={sandboxHosts} onChange={(event) => setSandboxHosts(event.target.value)} placeholder="sandbox.example.com, api-test.example.com" /></label>
        <label className="check-line"><input type="checkbox" checked={discoveryEnabled} onChange={(event) => setDiscoveryEnabled(event.target.checked)} /><span><strong>Public discovery enabled</strong><small>Reruns remain read-only and same-origin.</small></span></label>
        {save.error && <p className="form-error" role="alert">{save.error.message}</p>}
        {save.isSuccess && <p className="test-result" role="status">Configuration saved.</p>}
        <button className="button button-primary" disabled={save.isPending}><Save size={15} /> Save configuration</button>
      </form>
      <aside className="policy-panel">
        <p className="eyebrow">Safety policy</p>
        <h3>Production remains read-only.</h3>
        <p>Only manually created checks may use mutating methods. Browser journeys and checkout probes must stay on the sandbox hosts listed here.</p>
        <dl><div><dt>Automatic methods</dt><dd>GET · HEAD · OPTIONS</dd></div><div><dt>Response limit</dt><dd>First 1 MB</dd></div><div><dt>Request timeout</dt><dd>10 seconds</dd></div><div><dt>Raw retention</dt><dd>30 days</dd></div></dl>
      </aside>
    </div>
  );
}


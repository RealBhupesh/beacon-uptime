import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ExternalLink, Save } from "lucide-react";
import { useState, type FormEvent } from "react";
import { AnnouncementsPanel } from "../components/AnnouncementsPanel";
import { BadgesPanel } from "../components/BadgesPanel";
import { SitePicker } from "../components/SitePicker";
import { WorkspaceHeader } from "../components/WorkspaceHeader";
import { api } from "../lib/api";

interface StatusSettings {
  enabled: boolean;
  title: string;
  description: string;
  sites: Array<{ id: number; name: string; visible: boolean; badgeKey?: string | null }>;
}

export function StatusSettingsPage({ onLogout }: { onLogout(): Promise<void> }) {
  const settings = useQuery({ queryKey: ["status-settings"], queryFn: () => api<StatusSettings>("/api/settings/status-page") });
  return (
    <div className="app-shell">
      <WorkspaceHeader onLogout={onLogout} />
      <main className="dashboard">
        <section className="dashboard-heading">
          <div>
            <p className="eyebrow">Status page</p>
            <h1>Tell your visitors.</h1>
            <p>A public page with the sites you choose, their uptime over 30 days, incidents and planned maintenance.</p>
          </div>
        </section>
        {settings.error && <p className="form-error" role="alert">{settings.error.message}</p>}
        {settings.data && <Editor initial={settings.data} />}
        {settings.data && <AnnouncementsPanel published={settings.data.enabled} />}
        {settings.data && <BadgesPanel published={settings.data.enabled} title={settings.data.title} sites={settings.data.sites} />}
      </main>
    </div>
  );
}

function Editor({ initial }: { initial: StatusSettings }) {
  const queryClient = useQueryClient();
  const [value, setValue] = useState({
    enabled: initial.enabled,
    title: initial.title,
    description: initial.description,
    siteIds: initial.sites.filter((site) => site.visible).map((site) => site.id),
  });
  const address = `${location.origin}/status`;
  const save = useMutation({
    mutationFn: () => api("/api/settings/status-page", { method: "PUT", body: JSON.stringify(value) }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["status-settings"] }),
  });

  function submit(event: FormEvent) {
    event.preventDefault();
    save.mutate();
  }

  return (
    <div className="settings-grid">
      <form className="builder-panel" onSubmit={submit}>
        <p className="eyebrow">Public page</p>
        <h2>What it shows.</h2>
        <label className="check-line"><input type="checkbox" checked={value.enabled} onChange={(event) => setValue({ ...value, enabled: event.target.checked })} /><span><strong>Publish the page</strong><small>Anyone with the address can open it, without signing in.</small></span></label>
        <label>Title<input value={value.title} onChange={(event) => setValue({ ...value, title: event.target.value })} required maxLength={80} /></label>
        <label>Introduction <span>optional</span><textarea rows={3} maxLength={300} value={value.description} onChange={(event) => setValue({ ...value, description: event.target.value })} /></label>
        <SitePicker legend="Sites on the page" sites={initial.sites} selected={value.siteIds} onChange={(siteIds) => setValue({ ...value, siteIds })} />
        {save.error && <p className="form-error" role="alert">{save.error.message}</p>}
        {save.isSuccess && <p className="test-result" role="status">Saved. {value.enabled ? "The page is public." : "The page is not public."}</p>}
        <div className="builder-actions"><button className="button button-primary" disabled={save.isPending}><Save size={15} /> Save status page</button></div>
      </form>
      <aside className="policy-panel">
        <p className="eyebrow">Address</p>
        <h3>{initial.enabled ? "Published" : "Not published"}</h3>
        <p>{address}</p>
        {initial.enabled && <a className="button button-secondary" href="/status" target="_blank" rel="noreferrer"><ExternalLink size={14} /> Open the page</a>}
        {initial.enabled && <p>Feed readers can follow <a href="/api/status/feed.xml">{location.origin}/api/status/feed.xml</a></p>}
        <p>Visitors see site names, status and uptime. They never see addresses, checks, error messages or who responded. Notes on an incident appear only if you mark them as public.</p>
      </aside>
    </div>
  );
}

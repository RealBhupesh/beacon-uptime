import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { format } from "date-fns";
import { CalendarClock, Pause, Pencil, Play, Plus, Save, Trash2 } from "lucide-react";
import { useRef, useState, type FormEvent } from "react";
import { SitePicker } from "../components/SitePicker";
import { TimeZoneSelect } from "../components/TimeZoneSelect";
import { WorkspaceHeader } from "../components/WorkspaceHeader";
import { api, type DashboardData, type MaintenanceWindow } from "../lib/api";
import { formatSeconds } from "../lib/format";
import { localTimeZone } from "../lib/time-zones";

const newForm = () => {
  const start = new Date(Date.now() + 60 * 60_000);
  start.setMinutes(0, 0, 0);
  return {
    id: null as number | null,
    name: "",
    allSites: false,
    siteIds: [] as number[],
    startLocal: format(start, "yyyy-MM-dd'T'HH:mm"),
    timeZone: localTimeZone,
    durationMinutes: 60,
    repeat: "none" as MaintenanceWindow["repeat"],
    announce: true,
  };
};

const repeats = { none: "Once", daily: "Every day", weekly: "Every week" };

function schedule(window: MaintenanceWindow): string {
  const length = formatSeconds(window.durationMinutes * 60);
  if (window.activeUntil) return `In progress until ${format(new Date(window.activeUntil), "MMM d, HH:mm")}`;
  if (window.nextStart) return `Next ${format(new Date(window.nextStart), "EEE, MMM d, HH:mm")} for ${length}`;
  return window.enabled ? "Finished" : `${repeats[window.repeat]}, ${length}`;
}

export function MaintenancePage({ onLogout }: { onLogout(): Promise<void> }) {
  const queryClient = useQueryClient();
  const formElement = useRef<HTMLFormElement>(null);
  const [form, setForm] = useState(newForm);
  const windows = useQuery({
    queryKey: ["maintenance"],
    queryFn: () => api<{ windows: MaintenanceWindow[] }>("/api/maintenance"),
    refetchInterval: 30_000,
  });
  const dashboard = useQuery({ queryKey: ["dashboard"], queryFn: () => api<DashboardData>("/api/dashboard") });
  const refresh = () => queryClient.invalidateQueries();
  const save = useMutation({
    mutationFn: () => {
      const { id, ...input } = form;
      return api(id === null ? "/api/maintenance" : `/api/maintenance/${id}`, { method: id === null ? "POST" : "PUT", body: JSON.stringify(input) });
    },
    onSuccess: async () => {
      setForm(newForm());
      await refresh();
    },
  });
  const toggle = useMutation({
    mutationFn: ({ id, enabled }: { id: number; enabled: boolean }) =>
      api(`/api/maintenance/${id}/enabled`, { method: "PATCH", body: JSON.stringify({ enabled }) }),
    onSuccess: refresh,
  });
  const remove = useMutation({
    mutationFn: (id: number) => api(`/api/maintenance/${id}`, { method: "DELETE" }),
    onSuccess: async (_result, id) => {
      setForm((current) => (current.id === id ? newForm() : current));
      await refresh();
    },
  });

  const list = windows.data?.windows ?? [];
  const sites = dashboard.data?.sites ?? [];
  const editing = form.id !== null;
  const error = windows.error ?? toggle.error ?? remove.error;

  function edit({ id, name, allSites, siteIds, startLocal, timeZone, durationMinutes, repeat, announce }: MaintenanceWindow) {
    save.reset();
    setForm({ id, name, allSites, siteIds, startLocal, timeZone, durationMinutes, repeat, announce });
    formElement.current?.scrollIntoView({ block: "center" });
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    save.mutate();
  }

  return (
    <div className="app-shell">
      <WorkspaceHeader onLogout={onLogout} />
      <main className="dashboard">
        <section className="dashboard-heading">
          <div>
            <p className="eyebrow">Maintenance</p>
            <h1>Planned, not down.</h1>
            <p>During a window Beacon keeps checking but sends no outage alerts, and the time doesn't count against uptime.</p>
          </div>
        </section>
        <div className="builder-grid">
          <form className="builder-panel" onSubmit={submit} ref={formElement}>
            <p className="eyebrow">{editing ? "Edit window" : "New window"}</p>
            <h2>{editing ? "Change the plan." : "Plan some work."}</h2>
            <label>What is happening<input value={form.name} onChange={(event) => setForm({ ...form, name: event.target.value })} required maxLength={80} placeholder="Database upgrade" /></label>
            <label className="option"><input type="checkbox" checked={form.allSites} onChange={(event) => setForm({ ...form, allSites: event.target.checked })} />All sites</label>
            {!form.allSites && <SitePicker legend="Affected sites" sites={sites} selected={form.siteIds} onChange={(siteIds) => setForm({ ...form, siteIds })} />}
            <div className="form-split">
              <label>Starts<input type="datetime-local" value={form.startLocal} onChange={(event) => setForm({ ...form, startLocal: event.target.value.slice(0, 16) })} required /></label>
              <label>Lasts<div className="input-suffix"><input type="number" min={1} value={form.durationMinutes || ""} onChange={(event) => setForm({ ...form, durationMinutes: Number(event.target.value) })} required /><span>minutes</span></div></label>
            </div>
            <div className="form-split">
              <label>Repeats<select value={form.repeat} onChange={(event) => setForm({ ...form, repeat: event.target.value as MaintenanceWindow["repeat"] })}>
                {Object.entries(repeats).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
              </select></label>
              <TimeZoneSelect value={form.timeZone} onChange={(timeZone) => setForm({ ...form, timeZone })} />
            </div>
            <label className="option"><input type="checkbox" checked={form.announce} onChange={(event) => setForm({ ...form, announce: event.target.checked })} />Show on the public status page</label>
            {save.error && <p className="form-error" role="alert">{save.error.message}</p>}
            <div className="builder-actions">
              <button className="button button-primary" disabled={save.isPending}>{editing ? <Save size={15} /> : <Plus size={15} />} {editing ? "Save changes" : "Add window"}</button>
              {editing && <button type="button" className="button button-secondary" onClick={() => setForm(newForm())}>Cancel</button>}
            </div>
          </form>

          <section className="saved-panel">
            <div className="panel-heading"><div><p className="eyebrow">Schedule</p><h2>{windows.data ? list.length : "—"} {list.length === 1 ? "window" : "windows"}</h2></div><CalendarClock size={22} /></div>
            {windows.data && list.length === 0 && <div className="compact-empty"><CalendarClock /><strong>Nothing planned</strong><p>Add a window before a deployment or upgrade to keep it quiet.</p></div>}
            <div className="saved-list">
              {list.map((window) => (
                <article className="saved-request" key={window.id}>
                  <div>
                    <strong>{window.name}</strong>
                    <code className="wrap">{schedule(window)} · {window.allSites ? "All sites" : sites.filter((site) => window.siteIds.includes(site.id)).map((site) => site.name).join(", ") || "No sites left"}</code>
                  </div>
                  <span className={`status-pill status-${window.activeUntil ? "maintenance" : window.enabled && window.nextStart ? "unknown" : "paused"}`}>{window.activeUntil ? "In progress" : !window.enabled ? "Paused" : window.nextStart ? repeats[window.repeat] : "Finished"}</span>
                  <div className="saved-actions">
                    <button className="icon-button" onClick={() => edit(window)} aria-label={`Edit ${window.name}`}><Pencil size={14} /></button>
                    <button className="icon-button" onClick={() => toggle.mutate({ id: window.id, enabled: !window.enabled })} aria-label={`${window.enabled ? "Pause" : "Resume"} ${window.name}`}>{window.enabled ? <Pause size={14} /> : <Play size={14} />}</button>
                    <button className="icon-button icon-danger" onClick={() => globalThis.confirm(`Delete ${window.name}?${window.activeUntil ? " Alerts resume right away." : ""}`) && remove.mutate(window.id)} aria-label={`Delete ${window.name}`}><Trash2 size={14} /></button>
                  </div>
                </article>
              ))}
            </div>
            {error && <p className="form-error" role="alert">{error.message}</p>}
          </section>
        </div>
      </main>
    </div>
  );
}

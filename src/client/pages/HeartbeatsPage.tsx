import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { format, formatDistanceToNow } from "date-fns";
import { Copy, HeartPulse, Pause, Pencil, Play, Plus, Save, Trash2 } from "lucide-react";
import { useRef, useState, type FormEvent } from "react";
import { StatusPill } from "../components/StatusPill";
import { WorkspaceHeader } from "../components/WorkspaceHeader";
import { api, type Heartbeat } from "../lib/api";
import { formatSeconds, splitSeconds } from "../lib/format";

const units = [{ size: 60, label: "minutes" }, { size: 3600, label: "hours" }, { size: 86_400, label: "days" }];

const emptyForm = { id: null as number | null, name: "", period: { amount: 1, size: 86_400 }, grace: { amount: 1, size: 3600 } };

function DurationInput({ label, value, onChange }: { label: string; value: { amount: number; size: number }; onChange(value: { amount: number; size: number }): void }) {
  return (
    <div className="form-split">
      <label>{label}<input type="number" min={1} step={1} required value={value.amount || ""} onChange={(event) => onChange({ ...value, amount: Number(event.target.value) })} /></label>
      <label>Unit<select value={value.size} aria-label={`${label} unit`} onChange={(event) => onChange({ ...value, size: Number(event.target.value) })}>
        {units.map((unit) => <option key={unit.size} value={unit.size}>{unit.label}</option>)}
      </select></label>
    </div>
  );
}

export function HeartbeatsPage({ onLogout }: { onLogout(): Promise<void> }) {
  const queryClient = useQueryClient();
  const formElement = useRef<HTMLFormElement>(null);
  const [form, setForm] = useState(emptyForm);
  const [copied, setCopied] = useState<number | null>(null);
  const heartbeats = useQuery({
    queryKey: ["heartbeats"],
    queryFn: () => api<{ heartbeats: Heartbeat[] }>("/api/heartbeats"),
    refetchInterval: 30_000,
  });
  const refresh = () => queryClient.invalidateQueries();

  const save = useMutation({
    mutationFn: () =>
      api(form.id === null ? "/api/heartbeats" : `/api/heartbeats/${form.id}`, {
        method: form.id === null ? "POST" : "PUT",
        body: JSON.stringify({
          name: form.name,
          periodSeconds: form.period.amount * form.period.size,
          graceSeconds: form.grace.amount * form.grace.size,
        }),
      }),
    onMutate: () => form,
    onSuccess: async (_result, _input, submitted) => {
      // Whatever was typed while saving stays.
      setForm((current) => (current === submitted ? emptyForm : current));
      await refresh();
    },
  });
  const toggle = useMutation({
    mutationFn: ({ id, enabled }: { id: number; enabled: boolean }) =>
      api(`/api/heartbeats/${id}/enabled`, { method: "PATCH", body: JSON.stringify({ enabled }) }),
    onSuccess: refresh,
  });
  const remove = useMutation({
    mutationFn: (id: number) => api(`/api/heartbeats/${id}`, { method: "DELETE" }),
    onSuccess: async (_result, id) => {
      setForm((current) => (current.id === id ? emptyForm : current));
      await refresh();
    },
  });

  const list = heartbeats.data?.heartbeats ?? [];
  const editing = form.id !== null;
  const error = heartbeats.error ?? toggle.error ?? remove.error;
  const address = (heartbeat: Heartbeat) => `${window.location.origin}/api/ping/${heartbeat.token}`;

  function edit(heartbeat: Heartbeat) {
    save.reset();
    setForm({
      id: heartbeat.id,
      name: heartbeat.name,
      period: splitSeconds(heartbeat.periodSeconds),
      grace: splitSeconds(heartbeat.graceSeconds),
    });
    formElement.current?.scrollIntoView({ block: "center" });
  }

  async function copy(heartbeat: Heartbeat) {
    // Clipboard access can be refused; the address is on screen and can be selected by hand.
    const done = await navigator.clipboard?.writeText(address(heartbeat)).then(() => true, () => false);
    setCopied(done ? heartbeat.id : null);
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
            <p className="eyebrow">Heartbeats</p>
            <h1>Jobs that check in.</h1>
            <p>Have a backup or cron job request its address after each successful run. Beacon alerts you when a request doesn't arrive in time.</p>
          </div>
        </section>

        <div className="builder-grid">
          <form className="builder-panel" onSubmit={submit} ref={formElement}>
            <p className="eyebrow">{editing ? "Edit heartbeat" : "New heartbeat"}</p>
            <h2>{editing ? "Change the schedule." : "Expect a job."}</h2>
            <label>Job name<input value={form.name} onChange={(event) => setForm({ ...form, name: event.target.value })} required maxLength={80} placeholder="Nightly backup" /></label>
            <DurationInput label="Runs every" value={form.period} onChange={(period) => setForm({ ...form, period })} />
            <DurationInput label="Allowed delay" value={form.grace} onChange={(grace) => setForm({ ...form, grace })} />
            {save.error && <p className="form-error" role="alert">{save.error.message}</p>}
            <div className="builder-actions">
              <button className="button button-primary" disabled={save.isPending}>{editing ? <Save size={15} /> : <Plus size={15} />} {editing ? "Save changes" : "Add heartbeat"}</button>
              {editing && <button type="button" className="button button-secondary" onClick={() => setForm(emptyForm)}>Cancel</button>}
            </div>
            <div className="usage-note">
              <strong>In a crontab</strong>
              <code>0 3 * * * /opt/backup.sh &amp;&amp; curl -fsS -m 10 --retry 5 &lt;address&gt;</code>
              <p>Request <code>&lt;address&gt;/fail</code> instead to report a failed run right away. Anyone with the address can check in, so keep it private.</p>
            </div>
          </form>

          <section className="saved-panel">
            <div className="panel-heading"><div><p className="eyebrow">Expected jobs</p><h2>{heartbeats.data ? list.length : "—"} {list.length === 1 ? "heartbeat" : "heartbeats"}</h2></div><HeartPulse size={22} /></div>
            {heartbeats.data && list.length === 0 && <div className="compact-empty"><HeartPulse /><strong>No heartbeats yet</strong><p>Add one, then put its address at the end of the job.</p></div>}
            <div className="saved-list">
              {list.map((heartbeat) => (
                <article className="saved-request" key={heartbeat.id}>
                  <div>
                    <strong>{heartbeat.name}</strong>
                    <code className="wrap">Every {formatSeconds(heartbeat.periodSeconds)}, {formatSeconds(heartbeat.graceSeconds)} late allowed · {heartbeat.lastPingAt ? `last ping ${formatDistanceToNow(new Date(heartbeat.lastPingAt), { addSuffix: true })}` : "waiting for the first ping"}</code>
                  </div>
                  <StatusPill status={heartbeat.currentStatus} enabled={heartbeat.enabled} labels={{ healthy: "On schedule", down: "Needs attention", unknown: "Waiting" }} />
                  {heartbeat.token && <input className="ping-address" readOnly value={address(heartbeat)} aria-label={`Address for ${heartbeat.name}`} onFocus={(event) => event.target.select()} />}
                  {heartbeat.events.length > 0 && (
                    <ul className="event-list">
                      {heartbeat.events.map((event) => <li key={`${event.kind}-${event.occurredAt}`}><time>{format(new Date(event.occurredAt), "MMM d, HH:mm")}</time><span title={event.message}>{{ missed: "Ping missed", failed: "Failure reported", recovered: "Recovered" }[event.kind]}</span></li>)}
                    </ul>
                  )}
                  <div className="saved-actions">
                    <button className="button button-secondary" onClick={() => void copy(heartbeat)}><Copy size={14} /> {copied === heartbeat.id ? "Copied" : "Copy address"}</button>
                    <button className="icon-button" onClick={() => edit(heartbeat)} aria-label={`Edit ${heartbeat.name}`}><Pencil size={14} /></button>
                    <button className="icon-button" onClick={() => toggle.mutate({ id: heartbeat.id, enabled: !heartbeat.enabled })} aria-label={`${heartbeat.enabled ? "Pause" : "Resume"} ${heartbeat.name}`}>{heartbeat.enabled ? <Pause size={14} /> : <Play size={14} />}</button>
                    <button className="icon-button icon-danger" onClick={() => window.confirm(`Delete ${heartbeat.name}? Its address stops working.`) && remove.mutate(heartbeat.id)} aria-label={`Delete ${heartbeat.name}`}><Trash2 size={14} /></button>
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

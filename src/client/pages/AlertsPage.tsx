import { describeRules } from "../lib/rules";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { formatDistanceToNow } from "date-fns";
import { BellRing, ListFilter, Pause, Pencil, Play, Plus, Save, Send, Trash2 } from "lucide-react";
import { useRef, useState, type FormEvent } from "react";
import { AlertSettingsForm } from "../components/AlertSettingsForm";
import { RulesForm } from "../components/RulesForm";
import { WorkspaceHeader } from "../components/WorkspaceHeader";
import { api, type AlertChannel, type AlertRules, type DashboardData } from "../lib/api";

const kinds = {
  slack: { label: "Slack", placeholder: "https://hooks.slack.com/services/…", help: "In Slack, create an app with an incoming webhook for the channel you want." },
  discord: { label: "Discord", placeholder: "https://discord.com/api/webhooks/…", help: "In Discord, open the channel's settings, then Integrations and Webhooks." },
  webhook: { label: "Webhook", placeholder: "https://example.com/beacon", help: "Beacon sends a JSON POST request for every alert." },
};

const emptyForm = { id: null as number | null, kind: "slack" as AlertChannel["kind"], name: "", url: "", secret: "" };

export function AlertsPage({ onLogout }: { onLogout(): Promise<void> }) {
  const queryClient = useQueryClient();
  const formElement = useRef<HTMLFormElement>(null);
  const [form, setForm] = useState(emptyForm);
  const channels = useQuery({
    queryKey: ["channels"],
    queryFn: () => api<{ channels: AlertChannel[]; email?: { rules: AlertRules } }>("/api/channels"),
    refetchInterval: 30_000,
  });
  const dashboard = useQuery({ queryKey: ["dashboard"], queryFn: () => api<DashboardData>("/api/dashboard") });
  const refresh = () => queryClient.invalidateQueries();

  const save = useMutation({
    mutationFn: () =>
      api(form.id === null ? "/api/channels" : `/api/channels/${form.id}`, {
        method: form.id === null ? "POST" : "PUT",
        body: JSON.stringify({
          kind: form.kind,
          name: form.name,
          url: form.url || undefined,
          secret: form.kind === "webhook" && form.secret ? form.secret : undefined,
        }),
      }),
    onSuccess: async () => {
      setForm(emptyForm);
      await refresh();
    },
  });
  const test = useMutation({
    mutationFn: (id: number) => api(`/api/channels/${id}/test`, { method: "POST" }),
    onSettled: refresh,
  });
  const toggle = useMutation({
    mutationFn: ({ id, enabled }: { id: number; enabled: boolean }) =>
      api(`/api/channels/${id}/enabled`, { method: "PATCH", body: JSON.stringify({ enabled }) }),
    onSuccess: refresh,
  });
  const remove = useMutation({
    mutationFn: (id: number) => api(`/api/channels/${id}`, { method: "DELETE" }),
    onSuccess: async (_result, id) => {
      setForm((current) => (current.id === id ? emptyForm : current));
      await refresh();
    },
  });

  const [rulesFor, setRulesFor] = useState<number | "email" | null>(null);
  const saveRules = useMutation({
    mutationFn: ({ target, rules }: { target: number | "email"; rules: AlertRules }) =>
      api(`/api/channels/${target}/rules`, { method: "PUT", body: JSON.stringify(rules) }),
    onSuccess: async () => {
      setRulesFor(null);
      await refresh();
    },
  });

  const list = channels.data?.channels ?? [];
  const editing = form.id !== null;
  const error = channels.error ?? test.error ?? toggle.error ?? remove.error;
  const emailOn = dashboard.data?.system.emailConfigured;

  function edit(channel: AlertChannel) {
    save.reset();
    setForm({ ...emptyForm, id: channel.id, kind: channel.kind, name: channel.name });
    formElement.current?.scrollIntoView({ block: "center" });
  }

  const rulesButton = (target: number | "email", name: string) => (
    <button className="icon-button" aria-expanded={rulesFor === target} aria-label={`Rules for ${name}`} title="Rules" onClick={() => {
      saveRules.reset();
      setRulesFor(rulesFor === target ? null : target);
    }}><ListFilter size={14} /></button>
  );
  const rulesEditor = (target: number | "email", name: string, rules?: AlertRules) =>
    rulesFor === target && (
      <RulesForm
        name={name}
        rules={rules}
        sites={dashboard.data?.sites ?? []}
        busy={saveRules.isPending}
        error={saveRules.error?.message}
        onSave={(next) => saveRules.mutate({ target, rules: next })}
        onCancel={() => setRulesFor(null)}
      />
    );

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
            <p className="eyebrow">Alerts</p>
            <h1>Know first.</h1>
            <p>Outages, recoveries, slowdowns, expiring certificates and domains, and missed jobs. Every channel gets everything until you set rules for it.</p>
          </div>
        </section>

        <div className="builder-grid">
          <div className="panel-stack">
          <form className="builder-panel" onSubmit={submit} ref={formElement}>
            <p className="eyebrow">{editing ? "Edit channel" : "New channel"}</p>
            <h2>{editing ? "Change this channel." : "Add a channel."}</h2>
            {!editing && (
              <label>Type<select value={form.kind} onChange={(event) => setForm({ ...form, kind: event.target.value as AlertChannel["kind"] })}>
                {Object.entries(kinds).map(([kind, { label }]) => <option key={kind} value={kind}>{label}</option>)}
              </select></label>
            )}
            <label>Channel name<input value={form.name} onChange={(event) => setForm({ ...form, name: event.target.value })} required maxLength={80} placeholder="Operations" /></label>
            <label>Webhook URL<input type="url" value={form.url} onChange={(event) => setForm({ ...form, url: event.target.value })} required={!editing} autoComplete="off" placeholder={editing ? "Leave blank to keep the saved URL" : kinds[form.kind].placeholder} /></label>
            <p className="panel-copy">{kinds[form.kind].help} The URL is encrypted and not shown again.</p>
            {form.kind === "webhook" && (
              <label>Signing secret <span>optional</span><input type="password" value={form.secret} onChange={(event) => setForm({ ...form, secret: event.target.value })} maxLength={256} autoComplete="new-password" /></label>
            )}
            {form.kind === "webhook" && editing && <p className="panel-copy">Entering a new URL also replaces the signing secret.</p>}
            {save.error && <p className="form-error" role="alert">{save.error.message}</p>}
            <div className="builder-actions">
              <button className="button button-primary" disabled={save.isPending}>{editing ? <Save size={15} /> : <Plus size={15} />} {editing ? "Save changes" : "Add channel"}</button>
              {editing && <button type="button" className="button button-secondary" onClick={() => setForm(emptyForm)}>Cancel</button>}
            </div>
          </form>
          <AlertSettingsForm />
          </div>

          <section className="saved-panel">
            <div className="panel-heading"><div><p className="eyebrow">Destinations</p><h2>{channels.data ? list.length : "—"} {list.length === 1 ? "channel" : "channels"}</h2></div><BellRing size={22} /></div>
            <div className="saved-list">
              {emailOn !== undefined && (
                <article className="saved-request">
                  <div><span className="method-chip">Email</span><strong>Email</strong><code>{emailOn ? "Sent through Resend" : "Set RESEND_API_KEY, ALERT_EMAIL and ALERT_FROM on the Worker"}</code></div>
                  <span className={`status-pill status-${emailOn ? "healthy" : "paused"}`}>{emailOn ? "On" : "Off"}</span>
                  {emailOn && <p className="rules-line">{describeRules(channels.data?.email?.rules)}</p>}
                  {emailOn && <div className="saved-actions">{rulesButton("email", "Email")}</div>}
                  {rulesEditor("email", "Email", channels.data?.email?.rules)}
                </article>
              )}
              {list.map((channel) => (
                <article className="saved-request" key={channel.id}>
                  <div>
                    <span className="method-chip">{kinds[channel.kind].label}</span><strong>{channel.name}</strong>
                    <code>{channel.host}{channel.lastDeliveredAt ? ` · delivered ${formatDistanceToNow(new Date(channel.lastDeliveredAt), { addSuffix: true })}` : " · nothing sent yet"}</code>
                  </div>
                  <span className={`status-pill status-${!channel.enabled ? "paused" : channel.lastError ? "down" : "healthy"}`}>{!channel.enabled ? "Paused" : channel.lastError ? "Failing" : "On"}</span>
                  <p className="rules-line">{describeRules(channel.rules)}</p>
                  {channel.lastError && <p className="form-error saved-message">{channel.lastError}</p>}
                  <div className="saved-actions">
                    <button className="button button-secondary" onClick={() => test.mutate(channel.id)} disabled={test.isPending}><Send size={14} /> {test.isPending && test.variables === channel.id ? "Sending…" : "Send test"}</button>
                    {rulesButton(channel.id, channel.name)}
                    <button className="icon-button" onClick={() => edit(channel)} aria-label={`Edit ${channel.name}`}><Pencil size={14} /></button>
                    <button className="icon-button" onClick={() => toggle.mutate({ id: channel.id, enabled: !channel.enabled })} aria-label={`${channel.enabled ? "Pause" : "Resume"} ${channel.name}`}>{channel.enabled ? <Pause size={14} /> : <Play size={14} />}</button>
                    <button className="icon-button icon-danger" onClick={() => window.confirm(`Delete ${channel.name}? It will stop receiving alerts.`) && remove.mutate(channel.id)} aria-label={`Delete ${channel.name}`}><Trash2 size={14} /></button>
                  </div>
                  {rulesEditor(channel.id, channel.name, channel.rules)}
                </article>
              ))}
            </div>
            {test.isSuccess && <p className="test-result" role="status">Test message sent.</p>}
            {error && <p className="form-error" role="alert">{error.message}</p>}
          </section>
        </div>
      </main>
    </div>
  );
}

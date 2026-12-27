import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Pause, Pencil, Play, Plug, Plus, Save, Send, Trash2 } from "lucide-react";
import { useRef, useState, type FormEvent } from "react";
import { api, type SiteDetailData } from "../lib/api";
import { emptyPortForm, portFormToPayload, portToForm, type PortForm } from "../lib/port-form";
import { StatusPill } from "./StatusPill";

type Check = SiteDetailData["checks"][number];

export function PortsTab({ siteId, checks }: { siteId: number; checks: Check[] }) {
  const queryClient = useQueryClient();
  const formElement = useRef<HTMLElement>(null);
  const [form, setForm] = useState(emptyPortForm);
  const [editing, setEditing] = useState<Check | null>(null);
  const change = (patch: Partial<PortForm>) => setForm((current) => ({ ...current, ...patch }));
  const refresh = () => queryClient.invalidateQueries();
  const ports = checks.filter((check) => check.kind === "port");
  const blocked = Number(form.port) === 25;

  function open(check: Check | null) {
    save.reset();
    setEditing(check);
    setForm(check ? portToForm(check) : emptyPortForm);
    if (check) formElement.current?.scrollIntoView({ block: "start" });
  }

  const save = useMutation({
    mutationFn: () =>
      api(`/api/sites/${siteId}/ports${editing ? `/${editing.id}` : ""}`, {
        method: editing ? "PUT" : "POST",
        body: JSON.stringify(portFormToPayload(form)),
      }),
    onMutate: () => form,
    onSuccess: async (_result, _input, submitted) => {
      // Whatever was typed while saving stays.
      if (form === submitted) {
        setEditing(null);
        setForm(emptyPortForm);
      }
      await refresh();
    },
  });
  const test = useMutation({
    mutationFn: (id: number) =>
      api<{ state: string; message: string; latencyMs: number }>(`/api/sites/${siteId}/checks/${id}/test`, { method: "POST" }),
    onSuccess: refresh,
  });
  const toggle = useMutation({
    mutationFn: ({ id, enabled }: { id: number; enabled: boolean }) =>
      api(`/api/sites/${siteId}/checks/${id}/enabled`, { method: "PATCH", body: JSON.stringify({ enabled }) }),
    onSuccess: refresh,
  });
  const remove = useMutation({
    mutationFn: (id: number) => api(`/api/sites/${siteId}/checks/${id}`, { method: "DELETE" }),
    onSuccess: async (_result, id) => {
      if (editing?.id === id) open(null);
      await refresh();
    },
  });
  const error = test.error ?? toggle.error ?? remove.error;

  function submit(event: FormEvent) {
    event.preventDefault();
    if (!blocked) save.mutate();
  }

  return (
    <div className="builder-grid">
      <section className="builder-panel" ref={formElement}>
        <p className="eyebrow">{editing ? "Edit port check" : "TCP connection"}</p>
        <h2>{editing ? editing.name : "Watch a port."}</h2>
        <p className="panel-copy">For mail, databases, SSH and other services that do not speak HTTP. Beacon connects as often as the site is checked, sends nothing and disconnects.</p>
        <form className="builder-form" onSubmit={submit}>
          <label>Check name<input value={form.name} onChange={(event) => change({ name: event.target.value })} required maxLength={80} placeholder="Mail server" /></label>
          <div className="form-split port-address">
            <label>Host<input value={form.host} onChange={(event) => change({ host: event.target.value })} required maxLength={255} placeholder="mail.example.com" autoCapitalize="none" spellCheck={false} /></label>
            <label>Port<input type="number" inputMode="numeric" min={1} max={65535} value={form.port} onChange={(event) => change({ port: event.target.value })} required placeholder="465" aria-invalid={blocked} aria-describedby={blocked ? "port-blocked" : undefined} /></label>
          </div>
          {blocked && <p className="form-error" id="port-blocked" role="alert">Cloudflare blocks port 25. Use the mail server's port 465 (with TLS) or 587 instead.</p>}
          <label className="check-line"><input type="checkbox" checked={form.tls} onChange={(event) => change({ tls: event.target.checked })} /><span><strong>Connect with TLS</strong><small>For ports that are encrypted from the start, such as 465, 993 or 995. The certificate must be valid. Leave this off for STARTTLS ports such as 587.</small></span></label>
          <label>Greeting must contain <span>optional</span><input value={form.expectText} maxLength={200} onChange={(event) => change({ expectText: event.target.value })} placeholder="220" aria-describedby="greeting-hint" /></label>
          <p className="panel-copy" id="greeting-hint">Only for services that speak first: mail servers start with 220, SSH servers with SSH-. Capital letters matter.</p>
          <p className="panel-copy">Hosts behind Cloudflare&apos;s proxy cannot be checked, because Cloudflare does not let Beacon connect to its own addresses. Use the server&apos;s direct host name.</p>
          {save.error && <p className="form-error" role="alert">{save.error.message}</p>}
          <div className="builder-actions">
            <button className="button button-primary" disabled={save.isPending || blocked}>{editing ? <Save size={16} /> : <Plus size={16} />} {editing ? "Save changes" : "Save port check"}</button>
            {editing && <button type="button" className="button button-secondary" onClick={() => open(null)}>Cancel</button>}
          </div>
        </form>
      </section>

      <section className="saved-panel">
        <div className="panel-heading"><div><p className="eyebrow">Watched ports</p><h2>{ports.length} port {ports.length === 1 ? "check" : "checks"}</h2></div><Plug size={22} /></div>
        {ports.length === 0 && <div className="compact-empty"><Plug /><strong>No ports yet</strong><p>A failing port check opens an incident for this site, like any other check.</p></div>}
        <div className="saved-list">
          {ports.map((check) => (
            <article className="saved-request" key={check.id}>
              <div><span className="method-chip">{check.url.startsWith("tls:") ? "TLS" : "TCP"}</span><strong>{check.name}</strong><code>{check.url.replace(/^\w+:\/\//, "")}</code></div>
              <StatusPill status={check.currentStatus} enabled={check.enabled} />
              <div className="saved-actions">
                <button className="button button-secondary" onClick={() => test.mutate(check.id)} disabled={test.isPending} aria-label={`Test ${check.name} now`}><Send size={14} /> Test now</button>
                <button className="icon-button" onClick={() => open(check)} aria-label={`Edit ${check.name}`}><Pencil size={14} /></button>
                <button className="icon-button" onClick={() => toggle.mutate({ id: check.id, enabled: !check.enabled })} aria-label={`${check.enabled ? "Pause" : "Resume"} ${check.name}`}>{check.enabled ? <Pause size={14} /> : <Play size={14} />}</button>
                <button className="icon-button icon-danger" onClick={() => window.confirm(`Delete ${check.name} and its history?`) && remove.mutate(check.id)} aria-label={`Delete ${check.name}`}><Trash2 size={14} /></button>
              </div>
            </article>
          ))}
        </div>
        {test.data && <div className="test-result" role="status">{test.data.state} · {test.data.message} · {test.data.latencyMs} ms</div>}
        {error && <p className="form-error" role="alert">{error.message}</p>}
      </section>
    </div>
  );
}

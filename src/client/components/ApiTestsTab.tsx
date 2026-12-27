import { useMutation, useQueryClient } from "@tanstack/react-query";
import { FlaskConical, KeyRound, Pause, Pencil, Play, Plus, Save, Send, Trash2 } from "lucide-react";
import { useRef, useState, type FormEvent } from "react";
import { api, type SiteDetailData } from "../lib/api";
import { checkToForm, emptyCheckForm, formToPayload, SAFE_METHODS, type CheckForm } from "../lib/check-form";
import { StatusPill } from "./StatusPill";

interface ApiTestsTabProps {
  siteId: number;
  checks: SiteDetailData["checks"];
}

export function ApiTestsTab({ siteId, checks }: ApiTestsTabProps) {
  const queryClient = useQueryClient();
  const formElement = useRef<HTMLElement>(null);
  const [form, setForm] = useState(emptyCheckForm);
  const [editing, setEditing] = useState<SiteDetailData["checks"][number] | null>(null);
  const change = (patch: Partial<CheckForm>) => setForm((current) => ({ ...current, ...patch }));
  const refresh = () => queryClient.invalidateQueries();
  const manualChecks = checks.filter((check) => check.kind === "manual");

  const { method, authType } = form;
  const hasBody = !["GET", "HEAD"].includes(method);
  const mutating = !SAFE_METHODS.includes(method);

  function open(check: SiteDetailData["checks"][number] | null) {
    save.reset();
    setEditing(check);
    setForm(check ? checkToForm(check) : emptyCheckForm);
    if (check) formElement.current?.scrollIntoView({ block: "start" });
  }

  const save = useMutation({
    mutationFn: () =>
      api(`/api/sites/${siteId}/checks${editing ? `/${editing.id}` : ""}`, {
        method: editing ? "PUT" : "POST",
        body: JSON.stringify(formToPayload(form, editing ?? undefined)),
      }),
    onMutate: () => form,
    onSuccess: async (_result, _input, submitted) => {
      // Whatever was typed while saving stays.
      if (form === submitted) {
        setEditing(null);
        setForm(emptyCheckForm);
      }
      await refresh();
    },
  });
  const test = useMutation({
    mutationFn: (checkId: number) =>
      api<{ state: string; message: string; latencyMs: number }>(`/api/sites/${siteId}/checks/${checkId}/test`, { method: "POST" }),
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
    save.mutate();
  }

  return (
    <div className="builder-grid">
      <section className="builder-panel" ref={formElement}>
        <p className="eyebrow">{editing ? "Edit API test" : "Request builder"}</p>
        <h2>{editing ? editing.name : "Probe a private contract."}</h2>
        <p className="panel-copy">Bearer tokens, API keys, Basic auth, and custom secret headers are encrypted before storage.</p>
        <form className="builder-form" onSubmit={submit}>
          <label>Test name<input value={form.name} onChange={(event) => change({ name: event.target.value })} required placeholder="Create sandbox order" /></label>
          <div className="form-split method-url">
            <label>Method<select value={form.method} onChange={(event) => change({ method: event.target.value, sandboxConfirmed: false })}>{["GET", "HEAD", "OPTIONS", "POST", "PUT", "PATCH", "DELETE"].map((value) => <option key={value}>{value}</option>)}</select></label>
            <label>Endpoint URL<input type="url" value={form.url} onChange={(event) => change({ url: event.target.value, sandboxConfirmed: false })} required /></label>
          </div>
          <label>Authentication<select value={authType} onChange={(event) => change({ authType: event.target.value as CheckForm["authType"] })}>{editing?.credentialsConfigured && <option value="keep">Keep saved credentials</option>}<option value="none">None</option><option value="bearer">Bearer / API token</option><option value="basic">Basic auth</option></select></label>
          {authType === "bearer" && <label>Secret token<input type="password" value={form.token} onChange={(event) => change({ token: event.target.value })} required /></label>}
          {authType === "basic" && <div className="form-split"><label>Username<input value={form.username} onChange={(event) => change({ username: event.target.value })} required /></label><label>Password<input type="password" value={form.password} onChange={(event) => change({ password: event.target.value })} required /></label></div>}
          {editing?.credentialsConfigured && authType !== "keep" && <p className="panel-copy">Saving replaces all stored credentials of this test, including its secret header.</p>}
          {authType !== "keep" && <div className="form-split"><label>Secret header <span>optional</span><input value={form.headerName} onChange={(event) => change({ headerName: event.target.value })} placeholder="x-api-key" /></label><label>Secret value<input type="password" value={form.headerValue} onChange={(event) => change({ headerValue: event.target.value })} /></label></div>}
          {hasBody && <label>{editing?.bodyType && editing.bodyType !== "json" ? "Body" : "JSON body"}<textarea value={form.body} onChange={(event) => change({ body: event.target.value })} rows={6} placeholder={'{"cartId":"sandbox-cart"}'} /></label>}
          {mutating && <label className="check-line"><input type="checkbox" checked={form.sandboxConfirmed} onChange={(event) => change({ sandboxConfirmed: event.target.checked })} /><span><strong>This is a sandbox or test environment</strong><small>No production checkout mutations or real payment credentials.</small></span></label>}
          <div className="form-split">
            <label>Lowest accepted status<input type="number" min={100} max={599} value={form.statusMin} onChange={(event) => change({ statusMin: Number(event.target.value) })} required /></label>
            <label>Highest accepted status<input type="number" min={form.statusMin} max={599} value={form.statusMax} onChange={(event) => change({ statusMax: Number(event.target.value) })} required /></label>
          </div>
          <div className="form-split">
            <label>Degraded above (ms) <span>optional</span><input type="number" min={1} max={60000} value={form.maxLatency} onChange={(event) => change({ maxLatency: event.target.value })} /></label>
            {method !== "HEAD" && <label>Response must contain <span>optional</span><input value={form.expectedText} maxLength={500} onChange={(event) => change({ expectedText: event.target.value })} /></label>}
          </div>
          {save.error && <p className="form-error" role="alert">{save.error.message}</p>}
          <div className="builder-actions">
            <button className="button button-primary" disabled={save.isPending}>{editing ? <Save size={16} /> : <Plus size={16} />} {editing ? "Save changes" : "Save API test"}</button>
            {editing && <button type="button" className="button button-secondary" onClick={() => open(null)}>Cancel</button>}
          </div>
        </form>
      </section>

      <section className="saved-panel">
        <div className="panel-heading"><div><p className="eyebrow">Configured probes</p><h2>{manualChecks.length} API {manualChecks.length === 1 ? "test" : "tests"}</h2></div><KeyRound size={22} /></div>
        {manualChecks.length === 0 && <div className="compact-empty"><FlaskConical /><strong>No private probes yet</strong><p>Build one request on the left. Secrets will never be shown again after saving.</p></div>}
        <div className="saved-list">
          {manualChecks.map((check) => (
            <article className="saved-request" key={check.id}>
              <div><span className="method-chip">{check.method}</span><strong>{check.name}</strong><code>{check.url}</code></div>
              <StatusPill status={check.currentStatus} enabled={check.enabled} />
              <div className="saved-actions">
                <button className="button button-secondary" onClick={() => test.mutate(check.id)} disabled={test.isPending}><Send size={14} /> Test now</button>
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


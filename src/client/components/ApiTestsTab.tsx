import { useMutation, useQueryClient } from "@tanstack/react-query";
import { FlaskConical, KeyRound, Pause, Play, Plus, Send, Trash2 } from "lucide-react";
import { useState, type FormEvent } from "react";
import { api, type SiteDetailData } from "../lib/api";
import { StatusPill } from "./StatusPill";

interface ApiTestsTabProps {
  siteId: number;
  checks: SiteDetailData["checks"];
}

export function ApiTestsTab({ siteId, checks }: ApiTestsTabProps) {
  const queryClient = useQueryClient();
  const [name, setName] = useState("");
  const [url, setUrl] = useState("https://");
  const [method, setMethod] = useState("GET");
  const [authType, setAuthType] = useState("none");
  const [token, setToken] = useState("");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [headerName, setHeaderName] = useState("");
  const [headerValue, setHeaderValue] = useState("");
  const [body, setBody] = useState("");
  const [sandboxConfirmed, setSandboxConfirmed] = useState(false);
  const [statusMin, setStatusMin] = useState(200);
  const [statusMax, setStatusMax] = useState(299);
  const [maxLatency, setMaxLatency] = useState("");
  const [expectedText, setExpectedText] = useState("");
  const refresh = () => queryClient.invalidateQueries();
  const manualChecks = checks.filter((check) => check.kind === "manual");

  const hasBody = !["GET", "HEAD"].includes(method);

  const create = useMutation({
    mutationFn: () => {
      const auth =
        authType === "bearer"
          ? { type: "bearer", token }
          : authType === "basic"
            ? { type: "basic", username, password }
            : { type: "none" };
      return api(`/api/sites/${siteId}/checks`, {
        method: "POST",
        body: JSON.stringify({
          name,
          url,
          method,
          auth,
          secretHeaders: headerName ? [{ name: headerName, value: headerValue }] : [],
          body: hasBody && body ? body : null,
          bodyType: hasBody && body ? "json" : null,
          sandboxConfirmed,
          assertions: [
            { type: "status", min: statusMin, max: statusMax, critical: true },
            ...(maxLatency ? [{ type: "latency", maxMs: Number(maxLatency), critical: false }] : []),
            ...(expectedText && method !== "HEAD" ? [{ type: "text", value: expectedText, critical: true }] : []),
          ],
        }),
      });
    },
    onSuccess: async () => {
      setName("");
      setToken("");
      setPassword("");
      setHeaderValue("");
      setHeaderName("");
      setBody("");
      setExpectedText("");
      setMaxLatency("");
      setSandboxConfirmed(false);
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
    onSuccess: refresh,
  });
  const error = test.error ?? toggle.error ?? remove.error;

  function submit(event: FormEvent) {
    event.preventDefault();
    create.mutate();
  }

  return (
    <div className="builder-grid">
      <section className="builder-panel">
        <p className="eyebrow">Request builder</p>
        <h2>Probe a private contract.</h2>
        <p className="panel-copy">Bearer tokens, API keys, Basic auth, and custom secret headers are encrypted before storage.</p>
        <form className="builder-form" onSubmit={submit}>
          <label>Test name<input value={name} onChange={(event) => setName(event.target.value)} required placeholder="Create sandbox order" /></label>
          <div className="form-split method-url">
            <label>Method<select value={method} onChange={(event) => setMethod(event.target.value)}>{["GET", "HEAD", "OPTIONS", "POST", "PUT", "PATCH", "DELETE"].map((value) => <option key={value}>{value}</option>)}</select></label>
            <label>Endpoint URL<input type="url" value={url} onChange={(event) => setUrl(event.target.value)} required /></label>
          </div>
          <label>Authentication<select value={authType} onChange={(event) => setAuthType(event.target.value)}><option value="none">None</option><option value="bearer">Bearer / API token</option><option value="basic">Basic auth</option></select></label>
          {authType === "bearer" && <label>Secret token<input type="password" value={token} onChange={(event) => setToken(event.target.value)} required /></label>}
          {authType === "basic" && <div className="form-split"><label>Username<input value={username} onChange={(event) => setUsername(event.target.value)} required /></label><label>Password<input type="password" value={password} onChange={(event) => setPassword(event.target.value)} required /></label></div>}
          <div className="form-split"><label>Secret header <span>optional</span><input value={headerName} onChange={(event) => setHeaderName(event.target.value)} placeholder="x-api-key" /></label><label>Secret value<input type="password" value={headerValue} onChange={(event) => setHeaderValue(event.target.value)} /></label></div>
          {hasBody && <label>JSON body<textarea value={body} onChange={(event) => setBody(event.target.value)} rows={6} placeholder={'{"cartId":"sandbox-cart"}'} /></label>}
          {!["GET", "HEAD", "OPTIONS"].includes(method) && <label className="check-line"><input type="checkbox" checked={sandboxConfirmed} onChange={(event) => setSandboxConfirmed(event.target.checked)} /><span><strong>This is a sandbox or test environment</strong><small>No production checkout mutations or real payment credentials.</small></span></label>}
          <div className="form-split">
            <label>Lowest accepted status<input type="number" min={100} max={599} value={statusMin} onChange={(event) => setStatusMin(Number(event.target.value))} required /></label>
            <label>Highest accepted status<input type="number" min={statusMin} max={599} value={statusMax} onChange={(event) => setStatusMax(Number(event.target.value))} required /></label>
          </div>
          <div className="form-split">
            <label>Degraded above (ms) <span>optional</span><input type="number" min={1} max={60000} value={maxLatency} onChange={(event) => setMaxLatency(event.target.value)} /></label>
            {method !== "HEAD" && <label>Response must contain <span>optional</span><input value={expectedText} maxLength={500} onChange={(event) => setExpectedText(event.target.value)} /></label>}
          </div>
          {create.error && <p className="form-error" role="alert">{create.error.message}</p>}
          <button className="button button-primary" disabled={create.isPending}><Plus size={16} /> Save API test</button>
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


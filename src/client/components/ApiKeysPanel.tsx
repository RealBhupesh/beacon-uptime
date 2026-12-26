import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { formatDistanceToNow } from "date-fns";
import { KeyRound, Plus, Trash2 } from "lucide-react";
import { useState, type FormEvent } from "react";
import { api, type SessionUser } from "../lib/api";
import { RoleSelect } from "./TeamPanel";

type Role = SessionUser["role"];
interface ApiKey { id: number; name: string; role: Role; prefix: string; createdBy: string; lastUsedAt: string | null }

export function ApiKeysPanel() {
  const queryClient = useQueryClient();
  const [form, setForm] = useState({ name: "", role: "admin" as Role });
  const keys = useQuery({ queryKey: ["api-keys"], queryFn: () => api<{ keys: ApiKey[] }>("/api/access/keys") });
  const refresh = () => queryClient.invalidateQueries();
  const add = useMutation({
    mutationFn: () => api<{ key: string }>("/api/access/keys", { method: "POST", body: JSON.stringify(form) }),
    onSuccess: async () => {
      setForm({ ...form, name: "" });
      await refresh();
    },
  });
  const remove = useMutation({ mutationFn: (id: number) => api(`/api/access/keys/${id}`, { method: "DELETE" }), onSuccess: refresh });
  const list = keys.data?.keys ?? [];
  const error = keys.error ?? remove.error;

  return (
    <div className="builder-grid">
      <form className="builder-panel" onSubmit={(event: FormEvent) => {
        event.preventDefault();
        add.mutate();
      }}>
        <p className="eyebrow">New API key</p>
        <h2>Let a script in.</h2>
        <label>Name<input required maxLength={80} placeholder="Deploy pipeline" value={form.name} onChange={(event) => setForm({ ...form, name: event.target.value })} /></label>
        <RoleSelect value={form.role} onChange={(role) => setForm({ ...form, role })} />
        <p className="panel-copy">Keys can manage monitors, but never team members, other keys or backups.</p>
        {add.error && <p className="form-error" role="alert">{add.error.message}</p>}
        {add.data && (
          <div className="usage-note" role="status">
            <strong>Copy this key now. It is not shown again.</strong>
            <input className="ping-address" readOnly aria-label="New API key" value={add.data.key} onFocus={(event) => event.target.select()} />
            <code>{`curl -H "Authorization: Bearer <key>" ${location.origin}/api/sites`}</code>
          </div>
        )}
        <div className="builder-actions"><button className="button button-primary" disabled={add.isPending}><Plus size={15} /> Create key</button></div>
      </form>
      <section className="saved-panel">
        <div className="panel-heading"><div><p className="eyebrow">API keys</p><h2>{keys.data ? list.length : "—"} {list.length === 1 ? "key" : "keys"}</h2></div><KeyRound size={22} /></div>
        {keys.data && list.length === 0 && <div className="compact-empty"><KeyRound /><strong>No API keys</strong><p>Create one to add or pause monitors from a script or pipeline.</p></div>}
        <div className="saved-list">
          {list.map((key) => (
            <article className="saved-request" key={key.id}>
              <div><strong>{key.name}</strong><code className="wrap">{key.prefix}… · by {key.createdBy} · {key.lastUsedAt ? `used ${formatDistanceToNow(new Date(key.lastUsedAt), { addSuffix: true })}` : "never used"}</code></div>
              <span className="status-pill status-unknown">{key.role === "admin" ? "Full access" : "Read only"}</span>
              <div className="saved-actions"><button className="icon-button icon-danger" aria-label={`Delete key ${key.name}`} onClick={() => window.confirm(`Delete ${key.name}? Scripts that use it stop working right away.`) && remove.mutate(key.id)}><Trash2 size={14} /></button></div>
            </article>
          ))}
        </div>
        {error && <p className="form-error" role="alert">{error.message}</p>}
      </section>
    </div>
  );
}

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { formatDistanceToNow } from "date-fns";
import { KeyRound, Pause, Play, Plus, ShieldOff, Trash2, UsersRound } from "lucide-react";
import { useState, type FormEvent } from "react";
import { api, type SessionUser } from "../lib/api";

type Role = SessionUser["role"];
interface Member { id: number; username: string; name: string; role: Role; enabled: boolean; lastLoginAt: string | null; twoFactor?: boolean }

const blank = { name: "", username: "", role: "viewer" as Role, password: "" };

export function RoleSelect({ value, onChange, label = "Can" }: { value: Role; onChange(role: Role): void; label?: string }) {
  return (
    <label>{label}<select value={value} onChange={(event) => onChange(event.target.value as Role)}>
      <option value="viewer">Look only</option>
      <option value="admin">Change everything</option>
    </select></label>
  );
}

export function TeamPanel() {
  const queryClient = useQueryClient();
  const [form, setForm] = useState(blank);
  const [resetting, setResetting] = useState<{ id: number; password: string } | null>(null);
  const users = useQuery({ queryKey: ["users"], queryFn: () => api<{ users: Member[]; owner?: { twoFactor: boolean } }>("/api/access/users") });
  const refresh = () => queryClient.invalidateQueries();
  const add = useMutation({
    mutationFn: () => api("/api/access/users", { method: "POST", body: JSON.stringify(form) }),
    onSuccess: async () => {
      setForm(blank);
      await refresh();
    },
  });
  const update = useMutation({
    mutationFn: ({ id, ...input }: { id: number; role?: Role; enabled?: boolean; password?: string }) =>
      api(`/api/access/users/${id}`, { method: "PUT", body: JSON.stringify(input) }),
    onSuccess: async () => {
      setResetting(null);
      await refresh();
    },
  });
  const remove = useMutation({ mutationFn: (id: number) => api(`/api/access/users/${id}`, { method: "DELETE" }), onSuccess: refresh });
  const resetFactor = useMutation({ mutationFn: (id: number) => api(`/api/access/users/${id}/two-factor`, { method: "DELETE" }), onSuccess: refresh });
  const list = users.data?.users ?? [];
  const error = users.error ?? update.error ?? remove.error ?? resetFactor.error;

  return (
    <div className="builder-grid">
      <form className="builder-panel" onSubmit={(event: FormEvent) => {
        event.preventDefault();
        add.mutate();
      }}>
        <p className="eyebrow">New team member</p>
        <h2>Give someone their own login.</h2>
        <div className="form-split">
          <label>Name<input required maxLength={80} value={form.name} onChange={(event) => setForm({ ...form, name: event.target.value })} /></label>
          <label>Username<input required maxLength={40} autoCapitalize="none" autoComplete="off" value={form.username} onChange={(event) => setForm({ ...form, username: event.target.value })} /></label>
        </div>
        <RoleSelect value={form.role} onChange={(role) => setForm({ ...form, role })} />
        <label>First password<input type="password" autoComplete="new-password" required minLength={12} value={form.password} onChange={(event) => setForm({ ...form, password: event.target.value })} /></label>
        <p className="panel-copy">At least 12 characters. They can change it here after signing in.</p>
        {add.error && <p className="form-error" role="alert">{add.error.message}</p>}
        <div className="builder-actions"><button className="button button-primary" disabled={add.isPending}><Plus size={15} /> Add team member</button></div>
      </form>
      <section className="saved-panel">
        <div className="panel-heading"><div><p className="eyebrow">Team</p><h2>{users.data ? list.length : "—"} {list.length === 1 ? "member" : "members"}</h2></div><UsersRound size={22} /></div>
        {users.data && list.length === 0 && <div className="compact-empty"><UsersRound /><strong>Only you</strong><p>Everyone who has the owner password can change everything. Separate logins show who did what.</p></div>}
        <div className="saved-list">
          {list.map((user) => (
            <article className="saved-request" key={user.id}>
              <div><strong>{user.name}</strong><code className="wrap">{user.username} · {user.lastLoginAt ? `signed in ${formatDistanceToNow(new Date(user.lastLoginAt), { addSuffix: true })}` : "never signed in"} · two-factor {user.twoFactor ? "on" : "off"}</code></div>
              <span className={`status-pill status-${user.enabled ? "healthy" : "paused"}`}>{user.enabled ? (user.role === "admin" ? "Admin" : "Viewer") : "Blocked"}</span>
              <div className="saved-actions">
                <select aria-label={`Role of ${user.name}`} value={user.role} disabled={update.isPending} onChange={(event) => update.mutate({ id: user.id, role: event.target.value as Role })}><option value="viewer">Look only</option><option value="admin">Change everything</option></select>
                <button className="icon-button" aria-label={`Set a new password for ${user.name}`} title="New password" onClick={() => setResetting(resetting?.id === user.id ? null : { id: user.id, password: "" })}><KeyRound size={14} /></button>
                <button className="icon-button" aria-label={`${user.enabled ? "Block" : "Unblock"} ${user.name}`} onClick={() => update.mutate({ id: user.id, enabled: !user.enabled })}>{user.enabled ? <Pause size={14} /> : <Play size={14} />}</button>
                {user.twoFactor && <button className="icon-button" aria-label={`Reset two-factor sign-in of ${user.name}`} title="Reset two-factor sign-in" onClick={() => window.confirm(`Reset two-factor sign-in of ${user.name}? Do this only if you are sure the request came from them. They are signed out and can sign in with just their password until they set it up again.`) && resetFactor.mutate(user.id)}><ShieldOff size={14} /></button>}
                <button className="icon-button icon-danger" aria-label={`Delete ${user.name}`} onClick={() => window.confirm(`Delete ${user.name}? They are signed out right away.`) && remove.mutate(user.id)}><Trash2 size={14} /></button>
              </div>
              {resetting?.id === user.id && (
                <form className="rules-form" onSubmit={(event) => {
                  event.preventDefault();
                  update.mutate(resetting);
                }}>
                  <label>New password for {user.name}<input type="password" autoComplete="new-password" required minLength={12} value={resetting.password} onChange={(event) => setResetting({ ...resetting, password: event.target.value })} /></label>
                  <button className="button button-primary" disabled={update.isPending}>Set password</button>
                </form>
              )}
            </article>
          ))}
        </div>
        {users.data?.owner && <p className="panel-copy">The owner has two-factor sign-in {users.data.owner.twoFactor ? "on" : "off"}.</p>}
        {error && <p className="form-error" role="alert">{error.message}</p>}
      </section>
    </div>
  );
}

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { format } from "date-fns";
import { CircleStop, Megaphone, Pencil, Plus, Save, Trash2 } from "lucide-react";
import { useRef, useState, type FormEvent } from "react";
import { severities } from "../lib/announcements";
import { api, type Announcement } from "../lib/api";

const LOCAL = "yyyy-MM-dd'T'HH:mm";
const emptyForm = { editing: null as Announcement | null, name: "", body: "", severity: "info" as Announcement["severity"], endsAt: "" };
const localTime = (value: string | null) => (value ? format(new Date(value), LOCAL) : "");
const moment = (value: string) => format(new Date(value), "MMM d, HH:mm");

export function AnnouncementsPanel({ published }: { published: boolean }) {
  const queryClient = useQueryClient();
  const formElement = useRef<HTMLFormElement>(null);
  const [form, setForm] = useState(emptyForm);
  const { editing } = form;
  const announcements = useQuery({
    queryKey: ["announcements"],
    queryFn: () => api<{ announcements: Announcement[] }>("/api/announcements"),
    refetchInterval: 60_000,
  });
  const refresh = () => queryClient.invalidateQueries({ queryKey: ["announcements"] });
  /** Leaves the form if it shows an announcement that has just changed or gone. */
  const closeForm = (id: number) => setForm((current) => (current.editing?.id === id ? emptyForm : current));
  const save = useMutation({
    mutationFn: () => {
      // The field has no seconds, so an untouched end keeps its exact time.
      const untouched = editing && form.endsAt === localTime(editing.endsAt);
      const endsAt = untouched ? editing.endsAt : form.endsAt ? new Date(form.endsAt).toISOString() : null;
      const { name, body, severity } = form;
      return api(editing ? `/api/announcements/${editing.id}` : "/api/announcements", {
        method: editing ? "PUT" : "POST",
        body: JSON.stringify({ name, body, severity, endsAt }),
      });
    },
    onMutate: () => form,
    onSuccess: async (_result, _input, submitted) => {
      // Whatever was typed while saving stays.
      setForm((current) => (current === submitted ? emptyForm : current));
      await refresh();
    },
  });
  const end = useMutation({
    mutationFn: (id: number) => api(`/api/announcements/${id}/end`, { method: "POST" }),
    onSuccess: async (_result, id) => {
      closeForm(id);
      await refresh();
    },
  });
  const remove = useMutation({
    mutationFn: (id: number) => api(`/api/announcements/${id}`, { method: "DELETE" }),
    onSuccess: async (_result, id) => {
      closeForm(id);
      await refresh();
    },
  });
  const list = announcements.data?.announcements ?? [];
  const error = announcements.error ?? end.error ?? remove.error;

  function edit(entry: Announcement) {
    save.reset();
    setForm({ editing: entry, name: entry.name, body: entry.body, severity: entry.severity, endsAt: localTime(entry.endsAt) });
    formElement.current?.scrollIntoView({ block: "center" });
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    save.mutate();
  }

  return (
    <div className="builder-grid status-extras">
      <form className="builder-panel" onSubmit={submit} ref={formElement} aria-label="Announcement">
        <p className="eyebrow">{editing ? "Edit announcement" : "New announcement"}</p>
        <h2>{editing ? "Change the message." : "Say it yourself."}</h2>
        <p className="panel-copy">For problems the checks cannot see. It appears at the top of the public page right away.</p>
        <label>Headline<input value={form.name} onChange={(event) => setForm({ ...form, name: event.target.value })} required maxLength={120} placeholder="Payments are delayed" /></label>
        <label>Message<textarea rows={4} maxLength={2000} required value={form.body} onChange={(event) => setForm({ ...form, body: event.target.value })} /></label>
        <div className="form-split">
          <label>Severity<select value={form.severity} onChange={(event) => setForm({ ...form, severity: event.target.value as Announcement["severity"] })}>
            {Object.entries(severities).map(([value, { label }]) => <option key={value} value={value}>{label}</option>)}
          </select></label>
          <label>Ends, in your local time <span>optional</span><input type="datetime-local" value={form.endsAt} onChange={(event) => setForm({ ...form, endsAt: event.target.value.slice(0, 16) })} /></label>
        </div>
        {form.severity === "outage" && <p className="panel-copy">While this is shown, the page and the overall badge report an outage. The uptime of your sites does not change.</p>}
        {editing && !editing.active && <p className="panel-copy">This announcement has ended. Empty the end or choose a later one to show it again.</p>}
        {save.error && <p className="form-error" role="alert">{save.error.message}</p>}
        <div className="builder-actions">
          <button className="button button-primary" disabled={save.isPending}>{editing ? <Save size={15} /> : <Plus size={15} />} {editing ? "Save announcement" : "Post announcement"}</button>
          {editing && <button type="button" className="button button-secondary" onClick={() => setForm(emptyForm)}>Cancel</button>}
        </div>
      </form>

      <section className="saved-panel">
        <div className="panel-heading"><div><p className="eyebrow">Announcements</p><h2>{announcements.data ? list.filter((entry) => entry.active).length : "—"} showing</h2></div><Megaphone size={22} /></div>
        {!published && <p className="panel-copy">Nobody sees announcements until the page is published.</p>}
        {announcements.data && list.length === 0 && <div className="compact-empty"><Megaphone /><strong>Nothing announced</strong><p>Post a message when visitors should know something your checks cannot tell them.</p></div>}
        <div className="saved-list">
          {list.map((entry) => (
            <article className="saved-request" key={entry.id}>
              <div>
                <strong>{entry.name}</strong>
                <code className="wrap">{severities[entry.severity].label} · posted {moment(entry.createdAt)}{entry.endsAt && ` · ${entry.active ? "ends" : "ended"} ${moment(entry.endsAt)}`}</code>
              </div>
              <span className={`status-pill status-${entry.active ? severities[entry.severity].tone : "paused"}`}>{entry.active ? "Showing" : "Ended"}</span>
              <div className="saved-actions">
                <button className="icon-button" onClick={() => edit(entry)} aria-label={`Edit ${entry.name}`}><Pencil size={14} /></button>
                {entry.active && <button className="icon-button" disabled={end.isPending} onClick={() => end.mutate(entry.id)} aria-label={`End ${entry.name}`} title="End now"><CircleStop size={14} /></button>}
                <button className="icon-button icon-danger" onClick={() => window.confirm(`Delete ${entry.name}? It also disappears from the feed.`) && remove.mutate(entry.id)} aria-label={`Delete ${entry.name}`}><Trash2 size={14} /></button>
              </div>
            </article>
          ))}
        </div>
        {error && <p className="form-error" role="alert">{error.message}</p>}
      </section>
    </div>
  );
}

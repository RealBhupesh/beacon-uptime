import { useMutation, useQueryClient } from "@tanstack/react-query";
import { format, formatDistanceStrict } from "date-fns";
import { Check, MessageSquarePlus, Trash2 } from "lucide-react";
import { useState, type FormEvent } from "react";
import { api, type SiteIncident } from "../lib/api";
import { useSession } from "../lib/session";

const kinds: Record<string, string> = { opened: "Outage began", joined: "Affected", failed: "Failed again", recovered: "Recovered", closed: "Outage ended" };
const time = (value: string) => format(new Date(value), "MMM d, HH:mm:ss");

export function IncidentsTab({ incidents }: { incidents: SiteIncident[] }) {
  return (
    <section className="history-panel incidents-full">
      <div className="panel-heading"><div><p className="eyebrow">Grouped timeline</p><h2>Site incidents</h2></div><span>{incidents.length} retained</span></div>
      {incidents.length === 0 && <div className="compact-empty"><strong>No downtime incidents</strong><p>Degraded checks and monitor-platform warnings stay outside the outage ledger.</p></div>}
      <div className="incident-list">
        {incidents.map((incident) => <IncidentCard key={incident.id} incident={incident} />)}
      </div>
    </section>
  );
}

function IncidentCard({ incident }: { incident: SiteIncident }) {
  const { canEdit } = useSession();
  const queryClient = useQueryClient();
  const [note, setNote] = useState("");
  const [isPublic, setIsPublic] = useState(false);
  const [rootCause, setRootCause] = useState(incident.root_cause ?? "");
  const change = useMutation({
    mutationFn: ({ path, method, body }: { path: string; method: string; body?: object }) =>
      api(`/api/incidents/${incident.id}${path}`, { method, body: body && JSON.stringify(body) }),
    onSuccess: async (_result, { path, method }) => {
      if (method === "POST" && path === "/notes") {
        setNote("");
        setIsPublic(false);
      }
      await queryClient.invalidateQueries();
    },
  });
  const openedAt = incident.opened_at;
  const closedAt = incident.closed_at;
  const acknowledged = Boolean(incident.acknowledged_at);
  const affected = incident.affected_checks ? (JSON.parse(incident.affected_checks) as Array<{ name?: string; recoveredAt?: string | null }>) : [];
  const events = incident.events ?? [];
  const notes = incident.notes ?? [];

  function addNote(event: FormEvent) {
    event.preventDefault();
    change.mutate({ path: "/notes", method: "POST", body: { body: note, public: isPublic } });
  }

  return (
    <article className="incident-card">
      <div className={`incident-rail ${closedAt ? "closed" : ""}`} />
      <div>
        <div className="incident-card-head"><span>{closedAt ? "Recovered" : acknowledged ? "Being handled" : "Ongoing"}</span><time>{format(new Date(openedAt), "PPP p")}</time></div>
        <h3>{incident.cause}</h3>
        <p>{incident.opening_message}</p>
        {affected.length > 0 && <div className="affected-list">{affected.filter((item) => item.name).map((item, index) => <span key={`${item.name}-${index}`}>{item.name}{item.recoveredAt ? " · recovered" : " · affected"}</span>)}</div>}
        {closedAt && <small>Duration {formatDistanceStrict(new Date(openedAt), new Date(closedAt))}</small>}
        {acknowledged && <p className="incident-line">Acknowledged by {incident.acknowledged_by} at {time(incident.acknowledged_at!)}</p>}
        {incident.root_cause && !canEdit && <p className="incident-line"><strong>Cause:</strong> {incident.root_cause}</p>}

        {notes.length > 0 && (
          <ul className="note-list" aria-label="Notes">
            {notes.map((entry) => (
              <li key={entry.id}>
                <div><strong>{entry.author}</strong><time>{time(entry.created_at)}</time>{Boolean(entry.public) && <span className="mode-chip">Public</span>}</div>
                <p>{entry.body}</p>
                {canEdit && <button className="icon-button icon-danger" aria-label={`Delete note by ${entry.author}`} onClick={() => window.confirm("Delete this note?") && change.mutate({ path: `/notes/${entry.id}`, method: "DELETE" })}><Trash2 size={13} /></button>}
              </li>
            ))}
          </ul>
        )}

        {canEdit && (
          <div className="incident-actions">
            {!closedAt && (
              <button className="button button-secondary" disabled={change.isPending} onClick={() => change.mutate({ path: "/acknowledge", method: "POST", body: { acknowledged: !acknowledged } })}>
                <Check size={14} /> {acknowledged ? "Undo acknowledge" : "Acknowledge"}
              </button>
            )}
            <form onSubmit={addNote}>
              <label>Add a note<textarea rows={2} maxLength={2000} required value={note} onChange={(event) => setNote(event.target.value)} /></label>
              <div className="incident-form-row">
                <label className="option"><input type="checkbox" checked={isPublic} onChange={(event) => setIsPublic(event.target.checked)} />Show on the public status page</label>
                <button className="button button-secondary" disabled={change.isPending}><MessageSquarePlus size={14} /> Add note</button>
              </div>
            </form>
            <form className="incident-cause" onSubmit={(event) => {
              event.preventDefault();
              change.mutate({ path: "/cause", method: "PUT", body: { rootCause } });
            }}>
              <label>What caused it<input maxLength={500} value={rootCause} onChange={(event) => setRootCause(event.target.value)} placeholder="Add once you know" /></label>
              <button className="button button-secondary" disabled={change.isPending || rootCause === (incident.root_cause ?? "")}>Save cause</button>
            </form>
            {change.error && <p className="form-error" role="alert">{change.error.message}</p>}
          </div>
        )}

        {events.length > 0 && (
          <details className="incident-events">
            <summary>Timeline ({events.length})</summary>
            <ul className="event-list">{events.map((event, index) => <li key={index}><time>{time(event.occurred_at)}</time><span>{kinds[event.kind] ?? event.kind}{event.name ? ` · ${event.name}` : ""}{event.message ? `: ${event.message}` : ""}</span></li>)}</ul>
          </details>
        )}
      </div>
    </article>
  );
}

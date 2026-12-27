import { useMutation, useQueryClient } from "@tanstack/react-query";
import { format, formatDistanceToNow } from "date-fns";
import { Footprints, Pause, Pencil, Play, Plus, Send, Trash2 } from "lucide-react";
import { useRef, useState, type FormEvent } from "react";
import { api, type SiteDetailData } from "../lib/api";
import { emptyStep, journeyToSteps, stepsToPayload, type DraftStep } from "../lib/journey-form";
import { StatusPill } from "./StatusPill";

interface JourneysTabProps {
  siteId: number;
  journeys: SiteDetailData["journeys"];
  sandboxHosts: string[];
}

export function JourneysTab({ siteId, journeys, sandboxHosts }: JourneysTabProps) {
  const queryClient = useQueryClient();
  const formElement = useRef<HTMLFormElement>(null);
  const [editing, setEditing] = useState<SiteDetailData["journeys"][number] | null>(null);
  const [name, setName] = useState("");
  const [steps, setSteps] = useState<DraftStep[]>([emptyStep()]);

  const refresh = () => queryClient.invalidateQueries();

  function open(journey: SiteDetailData["journeys"][number] | null) {
    save.reset();
    setEditing(journey);
    setName(journey?.name ?? "");
    setSteps(journey ? journeyToSteps(journey) : [emptyStep()]);
    if (journey) formElement.current?.scrollIntoView({ block: "start" });
  }

  const save = useMutation({
    mutationFn: () =>
      api(`/api/sites/${siteId}/journeys${editing ? `/${editing.id}` : ""}`, {
        method: editing ? "PUT" : "POST",
        body: JSON.stringify({ name, ...stepsToPayload(steps) }),
      }),
    onSuccess: async () => {
      setEditing(null);
      setName("");
      setSteps([emptyStep()]);
      await refresh();
    },
  });
  const test = useMutation({
    mutationFn: (journeyId: number) => api<{ state: string; message: string; durationMs: number }>(`/api/sites/${siteId}/journeys/${journeyId}/test`, { method: "POST" }),
    onSuccess: refresh,
  });
  const toggle = useMutation({
    mutationFn: ({ id, enabled }: { id: number; enabled: boolean }) =>
      api(`/api/sites/${siteId}/journeys/${id}/enabled`, { method: "PATCH", body: JSON.stringify({ enabled }) }),
    onSuccess: refresh,
  });
  const remove = useMutation({
    mutationFn: (id: number) => api(`/api/sites/${siteId}/journeys/${id}`, { method: "DELETE" }),
    onSuccess: async (_result, id) => {
      if (editing?.id === id) open(null);
      await refresh();
    },
  });
  const error = test.error ?? toggle.error ?? remove.error;

  function update(index: number, patch: Partial<DraftStep>) {
    setSteps((current) => current.map((step, stepIndex) => stepIndex === index ? { ...step, ...patch } : step));
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    save.mutate();
  }

  return (
    <div className="tab-stack">
      <section className="tab-intro">
        <div><p className="eyebrow">Synthetic browser</p><h2>Walk the checkout path.</h2><p>One due sandbox journey runs each hour to stay inside the free Browser Run allowance. Production payment flows are blocked.</p></div>
        <div className="quota-note"><strong>10 min/day</strong><span>Cloudflare free browser budget</span></div>
      </section>

      <div className="journey-layout">
        <form className="builder-panel journey-builder" onSubmit={submit} ref={formElement}>
          {editing && <p className="eyebrow">Editing {editing.name}</p>}
          <label>Journey name<input value={name} onChange={(event) => setName(event.target.value)} required placeholder="Guest checkout" /></label>
          <p className="sandbox-line">Allowed hosts: {sandboxHosts.length ? sandboxHosts.join(", ") : "Add a sandbox host in Settings first"}</p>
          <div className="step-list">
            {steps.map((step, index) => (
              <article className="step-card" key={index}>
                <div className="step-number">{String(index + 1).padStart(2, "0")}</div>
                <div className="step-fields">
                  <label>Action<select value={step.type} onChange={(event) => update(index, { type: event.target.value })}>{["navigate", "click", "fill", "select", "waitFor", "waitForUrl", "assertText", "assertVisible", "assertUrl"].map((type) => <option key={type}>{type}</option>)}</select></label>
                  {step.type === "navigate" && <label>Sandbox URL<input type="url" value={step.value} onChange={(event) => update(index, { value: event.target.value })} /></label>}
                  {["click", "fill", "select", "waitFor", "assertVisible"].includes(step.type) && <>
                    <div className="form-split"><label>Locator<select value={step.locatorStrategy} onChange={(event) => update(index, { locatorStrategy: event.target.value })}><option value="role">Role</option><option value="label">Label</option><option value="text">Text</option><option value="testId">Test ID</option><option value="css">CSS fallback</option></select></label><label>Locator value<input value={step.locatorValue} onChange={(event) => update(index, { locatorValue: event.target.value })} /></label></div>
                    {step.locatorStrategy === "role" && <label>Accessible name <span>optional</span><input value={step.locatorName} onChange={(event) => update(index, { locatorName: event.target.value })} /></label>}
                  </>}
                  {["fill", "select", "waitForUrl", "assertText", "assertUrl"].includes(step.type) && <label>{step.type === "fill" && step.secret ? "Secret value" : "Value"}<input type={step.type === "fill" && step.secret ? "password" : "text"} placeholder={step.type === "fill" && step.secret && step.savedKey ? "Saved. Leave blank to keep it" : undefined} value={step.type === "fill" && step.secret ? step.secretValue : step.value} onChange={(event) => update(index, step.type === "fill" && step.secret ? { secretValue: event.target.value } : { value: event.target.value })} /></label>}
                  {step.type === "fill" && <label className="check-line compact-check"><input type="checkbox" checked={step.secret} onChange={(event) => update(index, { secret: event.target.checked })} /><span><strong>Encrypt this field</strong><small>Use for test cards, passwords, or tokens.</small></span></label>}
                </div>
                {steps.length > 1 && <button type="button" className="icon-button icon-danger" aria-label={`Remove step ${index + 1}`} onClick={() => setSteps((current) => current.filter((_, itemIndex) => itemIndex !== index))}><Trash2 size={14} /></button>}
              </article>
            ))}
          </div>
          <div className="builder-actions"><button type="button" className="button button-secondary" onClick={() => setSteps((current) => [...current, emptyStep()])}><Plus size={15} /> Add step</button><button className="button button-primary" disabled={save.isPending || sandboxHosts.length === 0}>{editing ? "Save changes" : "Save journey"}</button></div>
          {editing && <button type="button" className="button button-secondary" onClick={() => open(null)}>Cancel editing</button>}
          {save.error && <p className="form-error" role="alert">{save.error.message}</p>}
        </form>

        <section className="saved-panel">
          <div className="panel-heading"><div><p className="eyebrow">Hourly runs</p><h2>{journeys.length} {journeys.length === 1 ? "journey" : "journeys"}</h2></div><Footprints size={22} /></div>
          {journeys.length === 0 && <div className="compact-empty"><Footprints /><strong>No browser journeys</strong><p>Build a guided sandbox path to verify the experience behind your APIs.</p></div>}
          <div className="saved-list">
            {journeys.map((journey) => (
              <article className="saved-request" key={journey.id}>
                <div><strong>{journey.name}</strong><code>{journey.steps.length} ordered steps · {journey.secretsConfigured ? "secrets configured" : "no secrets"}{journey.lastRunAt ? ` · ran ${formatDistanceToNow(new Date(journey.lastRunAt), { addSuffix: true })}` : ""}</code></div>
                <StatusPill status={journey.currentStatus} enabled={journey.enabled} />
                {journey.currentStatus === "down" && journey.lastMessage && <p className="form-error saved-message">{journey.lastMessage}</p>}
                {journey.evidence && journey.evidence.length > 0 && (
                  <ul className="evidence-shots" aria-label={`Failure screenshots of ${journey.name}`}>
                    {journey.evidence.map((shot) => {
                      const taken = format(new Date(shot.createdAt), "MMM d, HH:mm");
                      return <li key={shot.id}><a href={`/api/evidence/${shot.id}`} target="_blank" rel="noreferrer"><img src={`/api/evidence/${shot.id}`} alt={`Page when it failed on ${taken}`} loading="lazy" /><small>{taken}</small></a></li>;
                    })}
                  </ul>
                )}
                <div className="saved-actions">
                  <button className="button button-secondary" onClick={() => test.mutate(journey.id)} disabled={test.isPending}><Send size={14} /> {test.isPending && test.variables === journey.id ? "Running…" : "Test now"}</button>
                  <button className="icon-button" onClick={() => open(journey)} aria-label={`Edit ${journey.name}`}><Pencil size={14} /></button>
                  <button className="icon-button" onClick={() => toggle.mutate({ id: journey.id, enabled: !journey.enabled })} aria-label={`${journey.enabled ? "Pause" : "Resume"} ${journey.name}`}>{journey.enabled ? <Pause size={14} /> : <Play size={14} />}</button>
                  <button className="icon-button icon-danger" onClick={() => window.confirm(`Delete ${journey.name} and its history?`) && remove.mutate(journey.id)} aria-label={`Delete ${journey.name}`}><Trash2 size={14} /></button>
                </div>
              </article>
            ))}
          </div>
          {test.data && <div className="test-result" role="status">{test.data.state} · {test.data.message} · {test.data.durationMs} ms</div>}
          {error && <p className="form-error" role="alert">{error.message}</p>}
        </section>
      </div>
    </div>
  );
}


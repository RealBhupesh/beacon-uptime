import { Save } from "lucide-react";
import { useState, type FormEvent } from "react";
import type { AlertRules } from "../lib/api";
import { EVERYTHING } from "../lib/rules";
import { localTimeZone } from "../lib/time-zones";
import { SitePicker } from "./SitePicker";
import { TimeZoneSelect } from "./TimeZoneSelect";

interface RulesFormProps {
  name: string;
  rules?: AlertRules;
  /** False for destinations that never receive the weekly summary. */
  offersSummary?: boolean;
  sites: Array<{ id: number; name: string }>;
  busy: boolean;
  error?: string;
  onSave(rules: AlertRules): void;
  onCancel(): void;
}

export function RulesForm({ name, rules = EVERYTHING, offersSummary = true, sites, busy, error, onSave, onCancel }: RulesFormProps) {
  const [value, setValue] = useState(rules);
  const quiet = value.quiet;

  function submit(event: FormEvent) {
    event.preventDefault();
    onSave(value);
  }

  return (
    <form className="rules-form" onSubmit={submit} aria-label={`Rules for ${name}`}>
      <label>Sites<select value={value.siteIds === null ? "all" : "some"} onChange={(event) => setValue({ ...value, siteIds: event.target.value === "all" ? null : sites.map((site) => site.id) })}>
        <option value="all">All sites, including new ones</option>
        <option value="some">Only the sites I choose</option>
      </select></label>
      {value.siteIds !== null && <SitePicker legend="Send alerts about" sites={sites} selected={value.siteIds} onChange={(siteIds) => setValue({ ...value, siteIds })} />}
      <label className="option"><input type="checkbox" checked={value.jobs} onChange={(event) => setValue({ ...value, jobs: event.target.checked })} />Missed and failed jobs</label>
      {offersSummary && <label className="option"><input type="checkbox" checked={value.summary} onChange={(event) => setValue({ ...value, summary: event.target.checked })} />Weekly summary</label>}
      <label className="option"><input type="checkbox" checked={quiet !== null} onChange={(event) => setValue({ ...value, quiet: event.target.checked ? { start: "22:00", end: "07:00", timeZone: localTimeZone } : null })} />Quiet hours</label>
      {quiet && (
        <>
          <div className="form-split">
            <label>From<input type="time" required value={quiet.start} onChange={(event) => setValue({ ...value, quiet: { ...quiet, start: event.target.value } })} /></label>
            <label>Until<input type="time" required value={quiet.end} onChange={(event) => setValue({ ...value, quiet: { ...quiet, end: event.target.value } })} /></label>
          </div>
          <TimeZoneSelect value={quiet.timeZone} onChange={(timeZone) => setValue({ ...value, quiet: { ...quiet, timeZone } })} />
          <p className="panel-copy">Alerts wait until quiet hours end. If an outage is over by then, you only hear that it recovered.</p>
        </>
      )}
      {error && <p className="form-error" role="alert">{error}</p>}
      <div className="builder-actions">
        <button className="button button-primary" disabled={busy}><Save size={14} /> Save rules</button>
        <button type="button" className="button button-secondary" onClick={onCancel}>Cancel</button>
      </div>
    </form>
  );
}

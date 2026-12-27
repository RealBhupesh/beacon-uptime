import { CHECK_INTERVALS, MAX_LABEL_LENGTH, MAX_LABELS } from "../../worker/domain/site-options";
import { intervalLabel } from "../lib/site-filter";

interface OrganizeFieldsProps {
  labels: string;
  interval: number;
  onLabels(labels: string): void;
  onInterval(minutes: number): void;
}

export function OrganizeFields({ labels, interval, onLabels, onInterval }: OrganizeFieldsProps) {
  return (
    <>
      <label>Labels <span>comma separated, up to {MAX_LABELS}</span><input value={labels} maxLength={MAX_LABELS * (MAX_LABEL_LENGTH + 2)} onChange={(event) => onLabels(event.target.value)} placeholder="production, client A" /></label>
      <label>
        Check this site
        <select value={interval} onChange={(event) => onInterval(Number(event.target.value))}>
          {CHECK_INTERVALS.map((minutes) => <option key={minutes} value={minutes}>{intervalLabel(minutes)}</option>)}
        </select>
        <span>{interval === 1 ? "Outages are noticed soonest this way." : `An outage can go unnoticed for up to ${interval} minutes. Once a check fails, the site is checked every minute until it recovers.`}</span>
      </label>
    </>
  );
}

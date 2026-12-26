import { timeZones } from "../lib/time-zones";

export function TimeZoneSelect({ value, onChange }: { value: string; onChange(value: string): void }) {
  return (
    <label>Time zone<select value={value} onChange={(event) => onChange(event.target.value)}>
      {(timeZones.includes(value) ? timeZones : [value, ...timeZones]).map((zone) => <option key={zone} value={zone}>{zone.replaceAll("_", " ")}</option>)}
    </select></label>
  );
}

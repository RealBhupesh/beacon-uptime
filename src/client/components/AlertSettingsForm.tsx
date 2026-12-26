import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Save } from "lucide-react";
import { useState, type FormEvent } from "react";
import { api, type AlertSettings } from "../lib/api";
import { localTimeZone } from "../lib/time-zones";
import { TimeZoneSelect } from "./TimeZoneSelect";

const REMINDERS = [[0, "Off"], [15, "Every 15 minutes"], [30, "Every 30 minutes"], [60, "Every hour"], [180, "Every 3 hours"], [720, "Every 12 hours"], [1440, "Every day"]] as const;
const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

export function AlertSettingsForm() {
  const settings = useQuery({ queryKey: ["alert-settings"], queryFn: () => api<AlertSettings>("/api/settings/alerts"), staleTime: Infinity });
  if (settings.error) return <p className="form-error" role="alert">{settings.error.message}</p>;
  return settings.data ? <Editor initial={settings.data} /> : null;
}

function Editor({ initial }: { initial: AlertSettings }) {
  const queryClient = useQueryClient();
  const [value, setValue] = useState<AlertSettings>(() =>
    initial.summary.enabled ? initial : { ...initial, summary: { ...initial.summary, timeZone: localTimeZone } },
  );
  const { summary } = value;
  const save = useMutation({
    mutationFn: () => api("/api/settings/alerts", { method: "PUT", body: JSON.stringify(value) }),
    onSuccess: () => queryClient.setQueryData(["alert-settings"], value),
  });

  function submit(event: FormEvent) {
    event.preventDefault();
    save.mutate();
  }

  return (
    <form className="builder-panel" onSubmit={submit}>
      <p className="eyebrow">Follow-ups</p>
      <h2>Reminders and summary.</h2>
      <label>Remind while a site is still down<select value={value.reminderMinutes} onChange={(event) => setValue({ ...value, reminderMinutes: Number(event.target.value) })}>
        {!REMINDERS.some(([minutes]) => minutes === value.reminderMinutes) && <option value={value.reminderMinutes}>Every {value.reminderMinutes} minutes</option>}
        {REMINDERS.map(([minutes, label]) => <option key={minutes} value={minutes}>{label}</option>)}
      </select></label>
      <p className="panel-copy">Reminders stop when someone acknowledges the incident.</p>
      <label className="option"><input type="checkbox" checked={summary.enabled} onChange={(event) => setValue({ ...value, summary: { ...summary, enabled: event.target.checked } })} />Send a weekly summary</label>
      {summary.enabled && (
        <>
          <div className="form-split">
            <label>Day<select value={summary.weekday} onChange={(event) => setValue({ ...value, summary: { ...summary, weekday: Number(event.target.value) } })}>
              {WEEKDAYS.map((day, index) => <option key={day} value={index}>{day}</option>)}
            </select></label>
            <label>Time<select value={summary.hour} onChange={(event) => setValue({ ...value, summary: { ...summary, hour: Number(event.target.value) } })}>
              {Array.from({ length: 24 }, (_, hour) => <option key={hour} value={hour}>{String(hour).padStart(2, "0")}:00</option>)}
            </select></label>
          </div>
          <TimeZoneSelect value={summary.timeZone} onChange={(timeZone) => setValue({ ...value, summary: { ...summary, timeZone } })} />
        </>
      )}
      {save.error && <p className="form-error" role="alert">{save.error.message}</p>}
      {save.isSuccess && <p className="test-result" role="status">Saved.</p>}
      <div className="builder-actions"><button className="button button-primary" disabled={save.isPending}><Save size={15} /> Save follow-ups</button></div>
    </form>
  );
}

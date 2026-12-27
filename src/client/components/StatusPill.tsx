import { CircleAlert, CircleCheck, CircleDashed, CirclePause, Gauge, Wrench } from "lucide-react";
import type { HealthState } from "../lib/api";

const states = {
  healthy: { label: "Operational", icon: CircleCheck },
  down: { label: "Incident", icon: CircleAlert },
  degraded: { label: "Degraded", icon: Gauge },
  unknown: { label: "Awaiting check", icon: CircleDashed },
  paused: { label: "Paused", icon: CirclePause },
  maintenance: { label: "Maintenance", icon: Wrench },
};

interface StatusPillProps {
  status: HealthState;
  enabled?: boolean;
  maintenance?: boolean;
  labels?: Partial<Record<HealthState, string>>;
}

export function StatusPill({ status, enabled = true, maintenance = false, labels }: StatusPillProps) {
  const state = !enabled ? "paused" : maintenance ? "maintenance" : status;
  const { label, icon: Icon } = states[state];
  return <span className={`status-pill status-${state}`}><Icon size={14} />{(state === status && labels?.[status]) || label}</span>;
}

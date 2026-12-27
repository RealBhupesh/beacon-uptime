import { CircleAlert, CircleCheck, CircleDashed, CirclePause, Gauge } from "lucide-react";
import type { HealthState } from "../lib/api";

const states = {
  healthy: { label: "Operational", icon: CircleCheck },
  down: { label: "Incident", icon: CircleAlert },
  degraded: { label: "Degraded", icon: Gauge },
  unknown: { label: "Awaiting check", icon: CircleDashed },
  paused: { label: "Paused", icon: CirclePause },
};

interface StatusPillProps {
  status: HealthState;
  enabled?: boolean;
  labels?: Partial<Record<HealthState, string>>;
}

export function StatusPill({ status, enabled = true, labels }: StatusPillProps) {
  const state = enabled ? status : "paused";
  const { label, icon: Icon } = states[state];
  return <span className={`status-pill status-${state}`}><Icon size={14} />{(enabled && labels?.[status]) || label}</span>;
}

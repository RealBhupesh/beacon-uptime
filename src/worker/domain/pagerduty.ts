import type { AlertEvent } from "./alert-channels";

/** The columns of a queued alert that say what it is about. They exist on every alert ever queued. */
export interface QueuedSubject {
  siteId: number | null;
  incidentId: number | null;
  kind: AlertEvent["kind"];
  idempotencyKey: string;
}

const PROBLEMS: AlertEvent["kind"][] = ["down", "reminder", "slow"];

/**
 * Names the problem an alert belongs to, so PagerDuty adds repeats to the open incident and closes
 * it on recovery. It is per site or job rather than per outage: if a recovery never got through,
 * the next one still closes the incident. null means the subject no longer exists.
 */
export function pageSubject({ siteId, incidentId, kind, idempotencyKey }: QueuedSubject): string | null {
  const job = idempotencyKey.match(/^heartbeat_(\d+)_/);
  if (job) return `job_${job[1]}`;
  if (siteId === null) {
    // The site was deleted. Its incident can still be closed, but nothing would ever close a new one.
    const deleted = kind === "recovery" && idempotencyKey.match(/^site_(\d+)_(incident|normal)_/);
    return deleted ? `site_${deleted[1]}${deleted[2] === "normal" ? "_slow" : ""}` : null;
  }
  if (kind === "down" || kind === "reminder") return `site_${siteId}`;
  if (kind === "recovery") return `site_${siteId}${incidentId === null ? "_slow" : ""}`;
  return `site_${siteId}_${kind}`;
}

/** Kinds that make an older alert of this kind about the same subject pointless, or even wrong. */
export function overtakenBy(kind: AlertEvent["kind"]): AlertEvent["kind"][] {
  if (kind === "recovery") return PROBLEMS;
  return PROBLEMS.includes(kind) ? ["recovery"] : [];
}

/** Outages are critical, everything with days or no hurry is a warning, and a summary pages nobody. */
export function pageSeverity(kind: AlertEvent["kind"]): "critical" | "warning" | "info" | null {
  if (kind === "down" || kind === "reminder") return "critical";
  if (kind === "test") return "info";
  return kind === "summary" || kind === "recovery" ? null : "warning";
}

import { alertSubject, alertText, type AlertEvent } from "../domain/alert-channels";

export interface QueuedAlert {
  siteId: number | null;
  incidentId: number | null;
  idempotencyKey: string;
  event: AlertEvent;
}

/** SQL deciding whether a destination with these rules wants the alert. Missing rules mean yes. */
function wanted(rules: string, alert: QueuedAlert): string {
  if (alert.event.kind === "summary") return `COALESCE(json_extract(${rules}, '$.summary'), 1) = 1`;
  if (alert.siteId === null) return `COALESCE(json_extract(${rules}, '$.jobs'), 1) = 1`;
  return `(json_extract(${rules}, '$.siteIds') IS NULL
    OR EXISTS (SELECT 1 FROM json_each(${rules}, '$.siteIds') WHERE value = ?1))`;
}

/**
 * Queues one delivery for email and one per enabled channel, following each destination's rules.
 * The optional guard is an SQL condition using parameters from ?7 on, so an alert can be tied to a
 * state change in the same transaction.
 */
export function alertStatements(
  binding: D1Database,
  alert: QueuedAlert,
  guard = "1",
  guardValues: unknown[] = [],
): D1PreparedStatement[] {
  const { event } = alert;
  const values = [
    alert.siteId,
    alert.incidentId,
    event.kind,
    alert.idempotencyKey,
    JSON.stringify({ subject: alertSubject(event), text: alertText(event), event }),
    event.occurredAt,
    ...guardValues,
  ];
  // Reading a weekly summary is not a job for whoever is on call.
  const summaryless = event.kind === "summary" ? " AND c.kind <> 'pagerduty'" : "";
  const insert = `INSERT INTO notifications
    (site_id, incident_id, channel_id, kind, idempotency_key, status, payload_json, attempts, created_at)`;
  return [
    `${insert} SELECT ?1, ?2, NULL, ?3, ?4, 'pending', ?5, 0, ?6
     WHERE ${wanted("(SELECT value FROM system_state WHERE key = 'email_rules')", alert)} AND ${guard}
     ON CONFLICT (idempotency_key) DO NOTHING`,
    `${insert} SELECT ?1, ?2, c.id, ?3, ?4 || '_channel_' || c.id, 'pending', ?5, 0, ?6
     FROM alert_channels c WHERE c.enabled = 1 AND ${wanted("c.rules_json", alert)}${summaryless} AND ${guard}
     ON CONFLICT (idempotency_key) DO NOTHING`,
  ].map((statement) => binding.prepare(statement).bind(...values));
}

export const compactTime = (at: string) => at.replace(/[^0-9A-Za-z]/g, "");

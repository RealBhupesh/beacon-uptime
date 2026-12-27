const RESOURCES: Record<string, { table: string; label: string }> = {
  sites: { table: "sites", label: "site" },
  checks: { table: "http_checks", label: "check" },
  ports: { table: "http_checks", label: "port check" },
  journeys: { table: "journeys", label: "journey" },
  channels: { table: "alert_channels", label: "alert channel" },
  heartbeats: { table: "heartbeats", label: "heartbeat" },
  maintenance: { table: "maintenance_windows", label: "maintenance window" },
  announcements: { table: "status_announcements", label: "announcement" },
  users: { table: "users", label: "team member" },
  keys: { table: "api_keys", label: "API key" },
};

const NAMED: Record<string, string> = {
  "PUT settings/alerts": "Changed alert settings",
  "PUT settings/status-page": "Changed the status page",
  "PUT channels/email/rules": "Changed the email rules",
  "POST notifications/test": "Sent a test alert",
  "POST auth/password": "Changed their password",
  "POST auth/two-factor/enable": "Turned on two-factor sign-in",
  "POST auth/two-factor/disable": "Turned off two-factor sign-in",
  "POST auth/two-factor/recovery-codes": "Created new recovery codes",
  "POST auth/sessions/revoke": "Signed out their other devices",
  "POST export": "Exported the setup",
  "POST import": "Imported a setup",
};

const ON_INCIDENT: Record<string, string> = {
  "POST acknowledge": "Changed the acknowledgement of an incident",
  "PUT cause": "Recorded the cause of an incident",
  "POST notes": "Added a note to an incident",
  "DELETE notes": "Deleted a note from an incident",
};

export interface Activity {
  action: string;
  /** Where the affected item's name can be found. */
  lookup?: { table: string; id: number };
  incidentId?: number;
  /** Several sites at once. */
  bulk?: { ids: number[]; enabled: boolean };
}

/** Puts a successful change into words. null means it is not worth recording. */
export function describeActivity(method: string, path: string, body?: { enabled?: unknown; ids?: unknown }): Activity | null {
  const parts = path.replace(/^\/api\//, "").split("/");
  const named = NAMED[`${method} ${parts.join("/")}`];
  if (named) return { action: named };
  if (parts[0] === "auth") return null;
  if (method === "PATCH" && parts.join("/") === "sites/enabled") {
    const ids = Array.isArray(body?.ids) ? body.ids.map(Number) : [];
    return { action: body?.enabled ? "Resumed sites" : "Paused sites", bulk: { ids, enabled: Boolean(body?.enabled) } };
  }
  if (parts[0] === "incidents") {
    return { action: ON_INCIDENT[`${method} ${parts[2]}`] ?? "Changed an incident", incidentId: Number(parts[1]) };
  }

  // The innermost resource is the one that changed: sites/3/checks/8 is about the check.
  let resource: (typeof RESOURCES)[string] | undefined;
  let id: number | undefined;
  let rest: string[] = [];
  for (let index = 0; index < parts.length; index += 1) {
    if (!Object.hasOwn(RESOURCES, parts[index])) continue;
    resource = RESOURCES[parts[index]];
    const next = Number(parts[index + 1]);
    id = Number.isSafeInteger(next) && next > 0 ? next : undefined;
    rest = parts.slice(index + (id ? 2 : 1));
  }
  if (!resource) return { action: `${method} ${path}` };
  const lookup = id ? { table: resource.table, id } : undefined;
  const verb =
    rest[0] === "enabled" ? (body?.enabled ? "Resumed" : "Paused")
    : rest[0] === "end" ? "Ended"
    : rest[0] === "test" ? "Tested"
    : rest[0] === "two-factor" ? "Reset two-factor sign-in of"
    : rest[0] === "discovery" ? "Searched for endpoints of"
    : method === "DELETE" ? "Deleted"
    : method === "POST" ? "Added"
    : "Changed";
  return { action: `${verb} ${resource.label}${rest[0] === "rules" ? " rules" : ""}`, lookup };
}

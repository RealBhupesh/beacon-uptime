import { index, integer, primaryKey, real, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";

export const monitors = sqliteTable("monitors", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  name: text("name").notNull(),
  url: text("url").notNull(),
  keyword: text("keyword"),
  enabled: integer("enabled", { mode: "boolean" }).notNull().default(true),
  certificateWarningDays: integer("certificate_warning_days").notNull().default(14),
  currentStatus: text("current_status", { enum: ["up", "down", "unknown"] }).notNull().default("unknown"),
  lastCheckedAt: text("last_checked_at"),
  lastLatencyMs: integer("last_latency_ms"),
  lastReason: text("last_reason"),
  certificateExpiresAt: text("certificate_expires_at"),
  lastCertificateCheckAt: text("last_certificate_check_at"),
  lastCertificateAlertAt: text("last_certificate_alert_at"),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
});

export const checks = sqliteTable(
  "checks",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    monitorId: integer("monitor_id")
      .notNull()
      .references(() => monitors.id, { onDelete: "cascade" }),
    checkedAt: text("checked_at").notNull(),
    ok: integer("ok", { mode: "boolean" }).notNull(),
    reason: text("reason").notNull(),
    message: text("message").notNull(),
    statusCode: integer("status_code"),
    latencyMs: integer("latency_ms").notNull(),
  },
  (table) => [index("checks_monitor_time_idx").on(table.monitorId, table.checkedAt)],
);

export const incidents = sqliteTable(
  "incidents",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    monitorId: integer("monitor_id")
      .notNull()
      .references(() => monitors.id, { onDelete: "cascade" }),
    openedAt: text("opened_at").notNull(),
    closedAt: text("closed_at"),
    cause: text("cause").notNull(),
    openingMessage: text("opening_message").notNull(),
    acknowledgedAt: text("acknowledged_at"),
    acknowledgedBy: text("acknowledged_by"),
    rootCause: text("root_cause"),
    lastReminderAt: text("last_reminder_at"),
  },
  (table) => [index("incidents_monitor_time_idx").on(table.monitorId, table.openedAt)],
);

export const leases = sqliteTable("leases", {
  key: text("key").primaryKey(),
  expiresAt: text("expires_at").notNull(),
});

export const alertDeliveries = sqliteTable("alert_deliveries", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  monitorId: integer("monitor_id").references(() => monitors.id, { onDelete: "set null" }),
  kind: text("kind").notNull(),
  sentAt: text("sent_at").notNull(),
  successful: integer("successful", { mode: "boolean" }).notNull(),
  error: text("error"),
});

export const sites = sqliteTable("sites", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  name: text("name").notNull(),
  primaryUrl: text("primary_url").notNull(),
  enabled: integer("enabled", { mode: "boolean" }).notNull().default(true),
  currentStatus: text("current_status", {
    enum: ["healthy", "degraded", "down", "unknown"],
  }).notNull().default("unknown"),
  certificateWarningDays: integer("certificate_warning_days").notNull().default(14),
  certificateExpiresAt: text("certificate_expires_at"),
  lastCertificateCheckAt: text("last_certificate_check_at"),
  lastCertificateAlertAt: text("last_certificate_alert_at"),
  certificateError: text("certificate_error"),
  sandboxHostsJson: text("sandbox_hosts_json").notNull().default("[]"),
  discoveryEnabled: integer("discovery_enabled", { mode: "boolean" }).notNull().default(true),
  statusVisible: integer("status_visible", { mode: "boolean" }).notNull().default(false),
  /** Names the site in public badge addresses instead of its id. */
  statusKey: text("status_key").unique("sites_status_key_idx"),
  slowFactor: integer("slow_factor").notNull().default(3),
  slowSince: text("slow_since"),
  domainMonitoring: integer("domain_monitoring", { mode: "boolean" }).notNull().default(true),
  dnsAddresses: integer("dns_addresses", { mode: "boolean" }).notNull().default(false),
  regionsJson: text("regions_json").notNull().default("[]"),
  labelsJson: text("labels_json").notNull().default("[]"),
  checkIntervalMinutes: integer("check_interval_minutes").notNull().default(1),
  uptimeTarget: real("uptime_target").notNull().default(99.9),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
});

export const httpChecks = sqliteTable(
  "http_checks",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    siteId: integer("site_id").notNull().references(() => sites.id, { onDelete: "cascade" }),
    kind: text("kind", { enum: ["primary", "discovered", "manual", "port"] }).notNull(),
    name: text("name").notNull(),
    url: text("url").notNull(),
    method: text("method").notNull().default("GET"),
    headersJson: text("headers_json").notNull().default("[]"),
    body: text("body"),
    bodyType: text("body_type"),
    assertionsJson: text("assertions_json").notNull().default("[]"),
    enabled: integer("enabled", { mode: "boolean" }).notNull().default(true),
    currentStatus: text("current_status", {
      enum: ["healthy", "degraded", "down", "unknown"],
    }).notNull().default("unknown"),
    lastCheckedAt: text("last_checked_at"),
    lastLatencyMs: integer("last_latency_ms"),
    lastReason: text("last_reason"),
    discoverySource: text("discovery_source"),
    confidence: integer("confidence"),
    deletedDiscoveryKey: text("deleted_discovery_key"),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (table) => [index("http_checks_site_idx").on(table.siteId)],
);

export const httpCheckSecrets = sqliteTable("http_check_secrets", {
  checkId: integer("check_id").primaryKey().references(() => httpChecks.id, { onDelete: "cascade" }),
  envelopeJson: text("envelope_json").notNull(),
  keyVersion: integer("key_version").notNull().default(1),
  updatedAt: text("updated_at").notNull(),
});

export const httpCheckResults = sqliteTable(
  "http_check_results",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    checkId: integer("check_id").notNull().references(() => httpChecks.id, { onDelete: "cascade" }),
    checkedAt: text("checked_at").notNull(),
    runKey: text("run_key").notNull(),
    manual: integer("manual", { mode: "boolean" }).notNull().default(false),
    state: text("state", { enum: ["healthy", "degraded", "down", "unknown"] }).notNull(),
    reason: text("reason").notNull(),
    message: text("message").notNull(),
    statusCode: integer("status_code"),
    latencyMs: integer("latency_ms").notNull(),
    assertionsJson: text("assertions_json").notNull().default("[]"),
    excerpt: text("excerpt"),
    maintenance: integer("maintenance", { mode: "boolean" }).notNull().default(false),
  },
  (table) => [
    uniqueIndex("http_check_results_run_key_idx").on(table.runKey),
    index("http_check_results_check_time_idx").on(table.checkId, table.checkedAt),
  ],
);

export const discoveryRuns = sqliteTable(
  "discovery_runs",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    siteId: integer("site_id").notNull().references(() => sites.id, { onDelete: "cascade" }),
    status: text("status", { enum: ["running", "completed", "partial", "failed"] }).notNull(),
    startedAt: text("started_at").notNull(),
    completedAt: text("completed_at"),
    candidatesFound: integer("candidates_found").notNull().default(0),
    activatedCount: integer("activated_count").notNull().default(0),
    warningsJson: text("warnings_json").notNull().default("[]"),
  },
  (table) => [index("discovery_runs_site_time_idx").on(table.siteId, table.startedAt)],
);

export const discoveryCandidates = sqliteTable(
  "discovery_candidates",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    siteId: integer("site_id").notNull().references(() => sites.id, { onDelete: "cascade" }),
    normalizedUrl: text("normalized_url").notNull(),
    method: text("method").notNull().default("GET"),
    source: text("source").notNull(),
    confidence: integer("confidence").notNull(),
    decision: text("decision", { enum: ["active", "suggested", "suppressed"] }).notNull(),
    firstSeenAt: text("first_seen_at").notNull(),
    lastSeenAt: text("last_seen_at").notNull(),
  },
  (table) => [
    uniqueIndex("discovery_candidates_site_url_idx").on(table.siteId, table.normalizedUrl, table.method),
  ],
);

export const siteIncidents = sqliteTable(
  "site_incidents",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    siteId: integer("site_id").notNull().references(() => sites.id, { onDelete: "cascade" }),
    openedAt: text("opened_at").notNull(),
    latestFailureAt: text("latest_failure_at").notNull(),
    closedAt: text("closed_at"),
    cause: text("cause").notNull(),
    openingMessage: text("opening_message").notNull(),
  },
  (table) => [
    index("site_incidents_site_time_idx").on(table.siteId, table.openedAt),
    index("site_incidents_closed_idx").on(table.closedAt),
  ],
);

export const incidentEvents = sqliteTable(
  "incident_events",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    incidentId: integer("incident_id").notNull().references(() => siteIncidents.id, { onDelete: "cascade" }),
    checkId: integer("check_id").references(() => httpChecks.id, { onDelete: "set null" }),
    kind: text("kind", { enum: ["opened", "joined", "failed", "recovered", "closed"] }).notNull(),
    occurredAt: text("occurred_at").notNull(),
    message: text("message").notNull(),
  },
  (table) => [index("incident_events_incident_time_idx").on(table.incidentId, table.occurredAt)],
);

export const incidentChecks = sqliteTable(
  "incident_checks",
  {
    incidentId: integer("incident_id").notNull().references(() => siteIncidents.id, { onDelete: "cascade" }),
    checkId: integer("check_id").notNull().references(() => httpChecks.id, { onDelete: "cascade" }),
    firstFailedAt: text("first_failed_at").notNull(),
    lastFailedAt: text("last_failed_at").notNull(),
    recoveredAt: text("recovered_at"),
  },
  (table) => [uniqueIndex("incident_checks_pair_idx").on(table.incidentId, table.checkId)],
);

export const incidentJourneys = sqliteTable(
  "incident_journeys",
  {
    incidentId: integer("incident_id").notNull().references(() => siteIncidents.id, { onDelete: "cascade" }),
    journeyId: integer("journey_id").notNull().references(() => journeys.id, { onDelete: "cascade" }),
    firstFailedAt: text("first_failed_at").notNull(),
    lastFailedAt: text("last_failed_at").notNull(),
    recoveredAt: text("recovered_at"),
  },
  (table) => [uniqueIndex("incident_journeys_pair_idx").on(table.incidentId, table.journeyId)],
);

export const journeys = sqliteTable(
  "journeys",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    siteId: integer("site_id").notNull().references(() => sites.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    enabled: integer("enabled", { mode: "boolean" }).notNull().default(true),
    currentStatus: text("current_status", {
      enum: ["healthy", "degraded", "down", "unknown"],
    }).notNull().default("unknown"),
    lastRunAt: text("last_run_at"),
    lastDurationMs: integer("last_duration_ms"),
    lastMessage: text("last_message"),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (table) => [index("journeys_site_idx").on(table.siteId)],
);

export const journeySteps = sqliteTable(
  "journey_steps",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    journeyId: integer("journey_id").notNull().references(() => journeys.id, { onDelete: "cascade" }),
    position: integer("position").notNull(),
    type: text("type").notNull(),
    configJson: text("config_json").notNull(),
  },
  (table) => [uniqueIndex("journey_steps_position_idx").on(table.journeyId, table.position)],
);

export const journeySecrets = sqliteTable("journey_secrets", {
  journeyId: integer("journey_id").primaryKey().references(() => journeys.id, { onDelete: "cascade" }),
  envelopeJson: text("envelope_json").notNull(),
  keyVersion: integer("key_version").notNull().default(1),
  updatedAt: text("updated_at").notNull(),
});

export const journeyResults = sqliteTable(
  "journey_results",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    journeyId: integer("journey_id").notNull().references(() => journeys.id, { onDelete: "cascade" }),
    checkedAt: text("checked_at").notNull(),
    runKey: text("run_key").notNull(),
    manual: integer("manual", { mode: "boolean" }).notNull().default(false),
    state: text("state", { enum: ["healthy", "degraded", "down", "unknown"] }).notNull(),
    message: text("message").notNull(),
    failedStep: integer("failed_step"),
    durationMs: integer("duration_ms").notNull(),
    artifactUrl: text("artifact_url"),
  },
  (table) => [
    uniqueIndex("journey_results_run_key_idx").on(table.runKey),
    index("journey_results_journey_time_idx").on(table.journeyId, table.checkedAt),
  ],
);

/** Where alerts go besides email. The envelope holds the encrypted address, key or token. */
export const alertChannels = sqliteTable("alert_channels", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  kind: text("kind", { enum: ["slack", "discord", "teams", "telegram", "pagerduty", "ntfy", "webhook"] }).notNull(),
  name: text("name").notNull(),
  host: text("host").notNull(),
  enabled: integer("enabled", { mode: "boolean" }).notNull().default(true),
  envelopeJson: text("envelope_json").notNull(),
  rulesJson: text("rules_json").notNull().default("{}"),
  lastDeliveredAt: text("last_delivered_at"),
  lastError: text("last_error"),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
});

/** Jobs that report to Beacon. Unrelated to the scheduler heartbeat in system_state. */
export const heartbeats = sqliteTable("heartbeats", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  name: text("name").notNull(),
  token: text("token").notNull().unique(),
  periodSeconds: integer("period_seconds").notNull(),
  graceSeconds: integer("grace_seconds").notNull(),
  enabled: integer("enabled", { mode: "boolean" }).notNull().default(true),
  currentStatus: text("current_status", { enum: ["healthy", "down", "unknown"] }).notNull().default("unknown"),
  lastPingAt: text("last_ping_at"),
  lastFailAt: text("last_fail_at"),
  watchedSince: text("watched_since").notNull(),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
});

export const heartbeatEvents = sqliteTable(
  "heartbeat_events",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    heartbeatId: integer("heartbeat_id").notNull().references(() => heartbeats.id, { onDelete: "cascade" }),
    kind: text("kind", { enum: ["missed", "failed", "recovered"] }).notNull(),
    occurredAt: text("occurred_at").notNull(),
    message: text("message").notNull(),
  },
  (table) => [index("heartbeat_events_time_idx").on(table.heartbeatId, table.occurredAt)],
);

export const notifications = sqliteTable(
  "notifications",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    siteId: integer("site_id").references(() => sites.id, { onDelete: "set null" }),
    incidentId: integer("incident_id").references(() => siteIncidents.id, { onDelete: "set null" }),
    channelId: integer("channel_id").references(() => alertChannels.id, { onDelete: "cascade" }),
    kind: text("kind", { enum: ["down", "recovery", "certificate", "reminder", "slow", "domain", "dns", "summary"] }).notNull(),
    idempotencyKey: text("idempotency_key").notNull(),
    status: text("status", { enum: ["pending", "sent", "retry", "failed"] }).notNull(),
    payloadJson: text("payload_json").notNull(),
    attempts: integer("attempts").notNull().default(0),
    nextAttemptAt: text("next_attempt_at"),
    lastError: text("last_error"),
    createdAt: text("created_at").notNull(),
    sentAt: text("sent_at"),
  },
  (table) => [
    uniqueIndex("notifications_idempotency_idx").on(table.idempotencyKey),
    index("notifications_due_idx").on(table.status, table.nextAttemptAt),
    index("notifications_channel_idx").on(table.channelId),
  ],
);

export const operationalWarnings = sqliteTable(
  "operational_warnings",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    siteId: integer("site_id").references(() => sites.id, { onDelete: "cascade" }),
    kind: text("kind").notNull(),
    message: text("message").notNull(),
    occurredAt: text("occurred_at").notNull(),
    resolvedAt: text("resolved_at"),
  },
  (table) => [index("operational_warnings_site_time_idx").on(table.siteId, table.occurredAt)],
);

export const checkDailyStats = sqliteTable(
  "check_daily_stats",
  {
    checkId: integer("check_id").notNull().references(() => httpChecks.id, { onDelete: "cascade" }),
    day: text("day").notNull(),
    total: integer("total").notNull().default(0),
    up: integer("up").notNull().default(0),
    latencyTotalMs: integer("latency_total_ms").notNull().default(0),
  },
  (table) => [primaryKey({ columns: [table.checkId, table.day] })],
);

export const systemState = sqliteTable("system_state", {
  key: text("key").primaryKey(),
  value: text("value").notNull(),
});

export const loginAttempts = sqliteTable("login_attempts", {
  client: text("client").primaryKey(),
  attempts: integer("attempts").notNull(),
  windowStartedAt: text("window_started_at").notNull(),
});

export const incidentNotes = sqliteTable(
  "incident_notes",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    incidentId: integer("incident_id").notNull().references(() => siteIncidents.id, { onDelete: "cascade" }),
    author: text("author").notNull(),
    body: text("body").notNull(),
    public: integer("public", { mode: "boolean" }).notNull().default(false),
    createdAt: text("created_at").notNull(),
  },
  (table) => [index("incident_notes_incident_idx").on(table.incidentId)],
);

/** Start times are local to the window's time zone, so repeats survive daylight saving changes. */
export const maintenanceWindows = sqliteTable("maintenance_windows", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  name: text("name").notNull(),
  allSites: integer("all_sites", { mode: "boolean" }).notNull().default(false),
  siteIdsJson: text("site_ids_json").notNull().default("[]"),
  startLocal: text("start_local").notNull(),
  timeZone: text("time_zone").notNull(),
  durationMinutes: integer("duration_minutes").notNull(),
  repeat: text("repeat", { enum: ["none", "daily", "weekly"] }).notNull().default("none"),
  announce: integer("announce", { mode: "boolean" }).notNull().default(true),
  enabled: integer("enabled", { mode: "boolean" }).notNull().default(true),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
});

export const journeyEvidence = sqliteTable(
  "journey_evidence",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    journeyId: integer("journey_id").notNull().references(() => journeys.id, { onDelete: "cascade" }),
    runKey: text("run_key").notNull().unique(),
    imageBase64: text("image_base64").notNull(),
    createdAt: text("created_at").notNull(),
  },
  (table) => [index("journey_evidence_journey_idx").on(table.journeyId)],
);

export const siteDomains = sqliteTable("site_domains", {
  siteId: integer("site_id").primaryKey().references(() => sites.id, { onDelete: "cascade" }),
  host: text("host").notNull(),
  zone: text("zone"),
  expiresAt: text("expires_at"),
  expiryCheckedAt: text("expiry_checked_at"),
  expiryError: text("expiry_error"),
  alertedThreshold: integer("alerted_threshold"),
  recordsJson: text("records_json").notNull().default("{}"),
  pendingJson: text("pending_json").notNull().default("{}"),
  dnsCheckedAt: text("dns_checked_at"),
  dnsError: text("dns_error"),
});

export const users = sqliteTable("users", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  username: text("username").notNull().unique(),
  name: text("name").notNull(),
  role: text("role", { enum: ["admin", "viewer"] }).notNull(),
  passwordHash: text("password_hash").notNull(),
  enabled: integer("enabled", { mode: "boolean" }).notNull().default(true),
  sessionVersion: integer("session_version").notNull().default(1),
  lastLoginAt: text("last_login_at"),
  createdAt: text("created_at").notNull(),
});

export const apiKeys = sqliteTable("api_keys", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  name: text("name").notNull(),
  role: text("role", { enum: ["admin", "viewer"] }).notNull(),
  prefix: text("prefix").notNull(),
  keyHash: text("key_hash").notNull().unique(),
  createdBy: text("created_by").notNull(),
  lastUsedAt: text("last_used_at"),
  createdAt: text("created_at").notNull(),
});

export const auditLog = sqliteTable(
  "audit_log",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    occurredAt: text("occurred_at").notNull(),
    actor: text("actor").notNull(),
    action: text("action").notNull(),
    target: text("target"),
  },
  (table) => [index("audit_log_time_idx").on(table.occurredAt)],
);

export const statusAnnouncements = sqliteTable("status_announcements", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  uid: text("uid").notNull().unique(),
  name: text("name").notNull(),
  body: text("body").notNull(),
  severity: text("severity", { enum: ["info", "warning", "outage"] }).notNull(),
  endsAt: text("ends_at"),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
});

export const twoFactor = sqliteTable(
  "two_factor",
  {
    /** "owner" or "user:<id>"; the owner has no row in users. */
    account: text("account").primaryKey(),
    userId: integer("user_id").references(() => users.id, { onDelete: "cascade" }),
    /** Encrypted with ENCRYPTION_KEY. */
    secretJson: text("secret_json").notNull(),
    /** null while setup is waiting for its first code. */
    enabledAt: text("enabled_at"),
    /** The newest time step a code was accepted for; older or equal ones are refused. */
    lastStep: integer("last_step").notNull().default(0),
    /** SHA-256 hashes of the unused recovery codes, each followed by a space. */
    recoveryHashes: text("recovery_hashes").notNull().default(""),
    createdAt: text("created_at").notNull(),
  },
  (table) => [index("two_factor_user_idx").on(table.userId)],
);

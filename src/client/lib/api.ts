export type HealthState = "healthy" | "degraded" | "down" | "unknown";

export interface SiteSummary {
  id: number;
  name: string;
  primary_url: string;
  enabled: number;
  current_status: HealthState;
  last_checked_at: string | null;
  average_latency_ms: number | null;
  certificate_expires_at: string | null;
  certificate_warning_days: number;
  check_count: number;
  uptime30d: number | null;
  recent_latency: number[];
  slow_since?: string | null;
  maintenance_until?: string | null;
  labels_json?: string;
  check_interval_minutes?: number;
}

export interface DashboardData {
  sites: SiteSummary[];
  summary: {
    total: number;
    limit: number;
    healthy: number;
    activeIncidents: number;
    averageLatency: number | null;
  };
  system: {
    lastRunAt: string | null;
    schedulerHealthy: boolean;
    emailConfigured: boolean;
    alertChannels: number;
    lateHeartbeats: string[];
    encryptionConfigured: boolean;
    regionsAvailable?: boolean;
    warnings: Array<{ id: number; kind: string; message: string; occurredAt: string }>;
  };
}

export interface SessionUser {
  kind: "owner" | "user" | "key";
  name: string;
  role: "admin" | "viewer";
}

export interface AlertRules {
  /** null means every site, including ones added later. */
  siteIds: number[] | null;
  jobs: boolean;
  summary: boolean;
  quiet: { start: string; end: string; timeZone: string } | null;
}

export interface AlertSettings {
  reminderMinutes: number;
  summary: { enabled: boolean; weekday: number; hour: number; timeZone: string };
}

export interface MaintenanceWindow {
  id: number;
  name: string;
  allSites: boolean;
  siteIds: number[];
  startLocal: string;
  timeZone: string;
  durationMinutes: number;
  repeat: "none" | "daily" | "weekly";
  announce: boolean;
  enabled: boolean;
  activeUntil: string | null;
  nextStart: string | null;
}

export interface SiteIncident {
  id: number;
  opened_at: string;
  closed_at: string | null;
  cause: string;
  opening_message: string;
  acknowledged_at?: string | null;
  acknowledged_by?: string | null;
  root_cause?: string | null;
  affected_checks?: string;
  events?: Array<{ kind: string; occurred_at: string; message: string; name: string | null }>;
  notes?: Array<{ id: number; author: string; body: string; public: number; created_at: string }>;
}

export interface CheckEvidence {
  id: number;
  checkName: string;
  url: string;
  method: string;
  checkedAt: string;
  state: HealthState;
  message: string;
  statusCode: number | null;
  latencyMs: number;
  assertionsJson: string;
  excerpt: string | null;
}

export type PublicStatus = "operational" | "degraded" | "outage" | "maintenance" | "unknown";

export interface Announcement {
  id: number;
  name: string;
  body: string;
  severity: "info" | "warning" | "outage";
  endsAt: string | null;
  createdAt: string;
  updatedAt: string;
  active: boolean;
}

export interface StatusPageData {
  title: string;
  description: string;
  updatedAt: string;
  overall: PublicStatus;
  /** Missing only in an answer cached from before an upgrade. */
  announcements?: Array<Omit<Announcement, "id" | "active">>;
  sites: Array<{ name: string; status: PublicStatus; uptime30d: number | null; daily: SiteDetailData["daily"] }>;
  incidents: Array<{ site: string; openedAt: string; closedAt: string | null; updates: Array<{ body: string; createdAt: string }> }>;
  maintenance: Array<{ name: string; sites: string[]; activeUntil: string | null; startsAt: string | null; durationMinutes: number }>;
}

export interface AlertChannel {
  id: number;
  kind: "slack" | "discord" | "teams" | "telegram" | "pagerduty" | "ntfy" | "webhook";
  name: string;
  host: string;
  enabled: boolean;
  lastDeliveredAt: string | null;
  lastError: string | null;
  rules?: AlertRules;
}

export interface Heartbeat {
  id: number;
  name: string;
  /** null for people who may only look. */
  token: string | null;
  periodSeconds: number;
  graceSeconds: number;
  enabled: boolean;
  currentStatus: HealthState;
  lastPingAt: string | null;
  events: Array<{ kind: "missed" | "failed" | "recovered"; occurredAt: string; message: string }>;
}

export interface SiteInput {
  name: string;
  primaryUrl: string;
  certificateWarningDays: number;
  sandboxHosts: string[];
  discoveryEnabled: boolean;
  slowFactor?: number;
  domainMonitoring?: boolean;
  dnsAddresses?: boolean;
  regions?: string[];
  labels?: string[];
  checkIntervalMinutes?: number;
  uptimeTarget?: number;
}

export interface SiteDetailData {
  site: {
    id: number;
    name: string;
    primaryUrl: string;
    enabled: boolean;
    currentStatus: HealthState;
    certificateExpiresAt: string | null;
    certificateError: string | null;
    certificateWarningDays: number;
    sandboxHostsJson: string;
    discoveryEnabled: boolean;
    slowFactor?: number;
    slowSince?: string | null;
    domainMonitoring?: boolean;
    dnsAddresses?: boolean;
    regionsJson?: string;
    labelsJson?: string;
    checkIntervalMinutes?: number;
    uptimeTarget?: number;
  };
  maintenanceUntil?: string | null;
  domain?: {
    zone: string | null;
    expiresAt: string | null;
    expiryError: string | null;
    recordsJson: string;
    dnsCheckedAt: string | null;
    dnsError: string | null;
  } | null;
  checks: Array<{
    id: number;
    siteId: number;
    kind: "primary" | "discovered" | "manual" | "port";
    name: string;
    url: string;
    method: string;
    enabled: boolean;
    currentStatus: HealthState;
    lastCheckedAt: string | null;
    lastLatencyMs: number | null;
    lastReason: string | null;
    headersJson: string;
    body: string | null;
    bodyType: string | null;
    assertionsJson: string;
    credentialsConfigured: boolean;
    discoverySource: string | null;
    confidence: number | null;
  }>;
  discoveryCandidates: Array<{
    id: number;
    normalizedUrl: string;
    method: string;
    source: string;
    confidence: number;
    decision: "active" | "suggested" | "suppressed";
  }>;
  journeys: Array<{
    id: number;
    name: string;
    enabled: boolean;
    currentStatus: HealthState;
    lastRunAt: string | null;
    lastDurationMs: number | null;
    lastMessage: string | null;
    secretsConfigured: boolean;
    evidence?: Array<{ id: number; createdAt: string }>;
    steps: Array<{ id: number; position: number; type: string; configJson: string }>;
  }>;
  incidents: SiteIncident[];
  warnings: Array<{ id: number; kind: string; message: string; occurredAt: string }>;
  daily: Array<{ day: string; total: number; up: number }>;
  results: Array<{
    id: number;
    check_id: number;
    check_name: string;
    check_kind: string;
    checked_at: string;
    manual: number;
    maintenance?: number;
    state: HealthState;
    reason: string;
    message: string;
    status_code: number | null;
    latency_ms: number;
  }>;
}

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

export const isUnauthorized = (error: unknown) => error instanceof ApiError && error.status === 401;

export async function api<T>(path: string, options?: RequestInit): Promise<T> {
  const response = await fetch(path, {
    ...options,
    headers: {
      "content-type": "application/json",
      ...options?.headers,
    },
  });

  if (!response.ok) {
    const payload = (await response.json().catch(() => null)) as
      | { error?: string; fields?: Record<string, string[]> }
      | null;
    const details = Object.values(payload?.fields ?? {}).flat().join(". ");
    throw new ApiError(
      details || payload?.error || `Request failed with HTTP ${response.status}`,
      response.status,
    );
  }
  if (response.status === 204) return undefined as T;
  return response.json() as Promise<T>;
}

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
    encryptionConfigured: boolean;
    warnings: Array<{ id: number; kind: string; message: string; occurredAt: string }>;
  };
}

export interface SiteInput {
  name: string;
  primaryUrl: string;
  certificateWarningDays: number;
  sandboxHosts: string[];
  discoveryEnabled: boolean;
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
  };
  checks: Array<{
    id: number;
    siteId: number;
    kind: "primary" | "discovered" | "manual";
    name: string;
    url: string;
    method: string;
    enabled: boolean;
    currentStatus: HealthState;
    lastCheckedAt: string | null;
    lastLatencyMs: number | null;
    lastReason: string | null;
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
    steps: Array<{ id: number; position: number; type: string; configJson: string }>;
  }>;
  incidents: Array<Record<string, unknown>>;
  warnings: Array<{ id: number; kind: string; message: string; occurredAt: string }>;
  daily: Array<{ day: string; total: number; up: number }>;
  results: Array<{
    id: number;
    check_id: number;
    check_name: string;
    check_kind: string;
    checked_at: string;
    manual: number;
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

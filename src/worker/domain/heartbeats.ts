import { z } from "zod";

const DAY = 86_400;

const heartbeatSchema = z.object({
  name: z.string().trim().min(1, "Name is required").max(80, "Name must be at most 80 characters"),
  periodSeconds: z
    .number("Enter how often the job runs")
    .int()
    .min(60, "Jobs can be expected at most once a minute")
    .max(366 * DAY, "Jobs must run at least once a year"),
  graceSeconds: z
    .number("Enter how late a ping may be")
    .int()
    .min(60, "Allow at least one minute of delay")
    .max(30 * DAY, "The allowed delay can be at most 30 days"),
});

export function validateHeartbeatInput(raw: unknown): { name: string; periodSeconds: number; graceSeconds: number } {
  const parsed = heartbeatSchema.safeParse(raw);
  if (!parsed.success) throw new Error(parsed.error.issues[0].message);
  return parsed.data;
}

/** 192 random bits: the token is the only thing protecting the public ping address. */
export function createHeartbeatToken(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(24)), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export interface HeartbeatState {
  enabled: boolean;
  currentStatus: "healthy" | "down" | "unknown";
  periodSeconds: number;
  graceSeconds: number;
  lastPingAt: string | null;
  lastFailAt: string | null;
  watchedSince: string;
}

export interface HeartbeatTransition {
  status: "healthy" | "down";
  /** Absent when the state changes without anything worth announcing. */
  event?: { kind: "missed" | "failed" | "recovered"; message: string; occurredAt: string };
}

export function describeDuration(seconds: number): string {
  for (const [unit, size] of [["day", DAY], ["hour", 3600], ["minute", 60]] as const) {
    if (seconds % size === 0) return `${seconds / size} ${unit}${seconds === size ? "" : "s"}`;
  }
  return `${seconds} seconds`;
}

/** Decides whether a heartbeat changed state. Nothing is expected before the very first ping. */
export function evaluateHeartbeat(heartbeat: HeartbeatState, now: Date): HeartbeatTransition | null {
  const { currentStatus, lastPingAt, lastFailAt, watchedSince, periodSeconds, graceSeconds } = heartbeat;
  if (!heartbeat.enabled) return null;
  if (lastFailAt) {
    if (currentStatus === "down") return null;
    return {
      status: "down",
      event: { kind: "failed", message: "The job reported a failure", occurredAt: lastFailAt },
    };
  }
  if (!lastPingAt) return null;

  // After a pause the schedule restarts, so pings missed meanwhile are not held against the job.
  const from = Math.max(Date.parse(lastPingAt), Date.parse(watchedSince));
  const deadline = from + (periodSeconds + graceSeconds) * 1000;
  if (now.getTime() >= deadline) {
    if (currentStatus === "down") return null;
    return {
      status: "down",
      event: {
        kind: "missed",
        message:
          `No ping received. The last one was at ${lastPingAt}; one is expected every ` +
          `${describeDuration(periodSeconds)}, with ${describeDuration(graceSeconds)} of delay allowed`,
        occurredAt: new Date(deadline).toISOString(),
      },
    };
  }
  if (currentStatus === "down") {
    return {
      status: "healthy",
      event: { kind: "recovered", message: "The job is reporting on schedule again", occurredAt: now.toISOString() },
    };
  }
  return currentStatus === "unknown" && lastPingAt >= watchedSince ? { status: "healthy" } : null;
}

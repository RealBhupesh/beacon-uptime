import { describe, expect, it } from "vitest";
import { describeDuration, evaluateHeartbeat, validateHeartbeatInput, type HeartbeatState } from "../src/worker/domain/heartbeats";

const at = (time: string) => new Date(`2026-06-13T${time}:00.000Z`);
const state = (patch: Partial<HeartbeatState> = {}): HeartbeatState => ({
  enabled: true,
  currentStatus: "healthy",
  periodSeconds: 3600,
  graceSeconds: 600,
  lastPingAt: at("10:00").toISOString(),
  lastFailAt: null,
  watchedSince: at("09:00").toISOString(),
  ...patch,
});

describe("heartbeat evaluation", () => {
  it("alerts once the period and the allowed delay have both passed", () => {
    expect(evaluateHeartbeat(state(), at("11:09"))).toBeNull();
    expect(evaluateHeartbeat(state(), at("11:10"))).toMatchObject({
      status: "down",
      event: { kind: "missed", occurredAt: at("11:10").toISOString() },
    });
    expect(evaluateHeartbeat(state({ currentStatus: "down" }), at("12:00"))).toBeNull();
  });

  it("expects nothing before the first ping or while paused", () => {
    expect(evaluateHeartbeat(state({ currentStatus: "unknown", lastPingAt: null }), at("23:00"))).toBeNull();
    expect(evaluateHeartbeat(state({ enabled: false }), at("23:00"))).toBeNull();
  });

  it("restarts the schedule after a pause without claiming the job is healthy", () => {
    const resumed = state({ currentStatus: "unknown", watchedSince: at("15:00").toISOString() });
    expect(evaluateHeartbeat(resumed, at("15:05"))).toBeNull();
    expect(evaluateHeartbeat(resumed, at("16:10"))).toMatchObject({ status: "down" });
  });

  it("reports explicit failures and recoveries, and becomes healthy quietly at first", () => {
    expect(evaluateHeartbeat(state({ lastFailAt: at("10:05").toISOString() }), at("10:05"))?.event?.kind).toBe("failed");
    expect(evaluateHeartbeat(state({ currentStatus: "down" }), at("10:01"))?.event?.kind).toBe("recovered");
    expect(evaluateHeartbeat(state({ currentStatus: "unknown" }), at("10:00"))).toEqual({ status: "healthy" });
  });

  it("validates schedules and describes them in whole units", () => {
    expect(() => validateHeartbeatInput({ name: "x", periodSeconds: 30, graceSeconds: 60 })).toThrow("once a minute");
    expect(() => validateHeartbeatInput({ name: "x", graceSeconds: 60 })).toThrow("how often");
    expect([86_400, 7200, 5400].map(describeDuration)).toEqual(["1 day", "2 hours", "90 minutes"]);
  });
});

import { describe, expect, it } from "vitest";
import { retentionCutoff } from "../src/worker/domain/retention";

describe("retention", () => {
  it("returns a cutoff exactly 30 days earlier", () => {
    const now = new Date("2026-06-12T12:00:00.000Z");
    expect(retentionCutoff(now).toISOString()).toBe("2026-05-13T12:00:00.000Z");
  });
});

import { describe, expect, it, vi } from "vitest";
import {
  HttpCheckRunner,
  type ExecutableHttpCheck,
} from "../src/worker/services/http-check-runner";

function check(overrides: Partial<ExecutableHttpCheck> = {}): ExecutableHttpCheck {
  return {
    id: 3,
    siteId: 1,
    name: "Checkout API",
    url: "https://sandbox.example.com/checkout",
    method: "GET",
    headers: [],
    secretHeaders: [],
    auth: { type: "none" },
    body: null,
    bodyType: null,
    assertions: [{ type: "status", min: 200, max: 299, critical: true }],
    ...overrides,
  };
}

describe("HttpCheckRunner", () => {
  it("executes authenticated requests and records sanitized scheduled results", async () => {
    const record = vi.fn().mockResolvedValue(true);
    const fetcher = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer secret-token");
      return new Response('{"token":"secret-token","ok":true}', { status: 200 });
    });
    const runner = new HttpCheckRunner(
      { recordHttpCheckResult: record },
      { fetch: fetcher },
    );

    const result = await runner.runOne(
      check({ auth: { type: "bearer", token: "secret-token" } }),
      { checkedAt: new Date("2026-06-13T10:00:00.000Z"), runKey: "check:3:minute:1" },
    );

    expect(result).toMatchObject({ state: "healthy", statusCode: 200 });
    expect(result.excerpt).toBeNull();
    expect(record).toHaveBeenCalledWith(expect.objectContaining({ manual: false, runKey: "check:3:minute:1" }));
  });

  it("classifies aborts as target timeouts", async () => {
    const runner = new HttpCheckRunner(
      { recordHttpCheckResult: vi.fn().mockResolvedValue(true) },
      {
        fetch: vi.fn((_input, init) => new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () =>
            reject(new DOMException("Aborted", "AbortError")),
          );
        })),
      },
      { timeoutMs: 5, confirmationDelayMs: 0 },
    );
    const result = await runner.runOne(check(), {
      checkedAt: new Date("2026-06-13T10:00:00.000Z"),
      runKey: "timeout",
    });
    expect(result).toMatchObject({ state: "down", reason: "timeout" });
  });

  it("keeps no more than five checks in flight", async () => {
    let active = 0;
    let peak = 0;
    const runner = new HttpCheckRunner(
      { recordHttpCheckResult: vi.fn().mockResolvedValue(true) },
      {
        fetch: vi.fn(async () => {
          active += 1;
          peak = Math.max(peak, active);
          await new Promise((resolve) => setTimeout(resolve, 2));
          active -= 1;
          return new Response("ok");
        }),
      },
    );

    await runner.runMany(
      Array.from({ length: 12 }, (_, index) => check({ id: index + 1 })),
      new Date("2026-06-13T10:00:00.000Z"),
    );
    expect(peak).toBe(5);
  });

  it("labels manual runs and excludes them from scheduled transitions", async () => {
    const record = vi.fn().mockResolvedValue(true);
    const runner = new HttpCheckRunner(
      { recordHttpCheckResult: record },
      { fetch: vi.fn().mockResolvedValue(new Response("ok")) },
    );
    await runner.runOne(check(), {
      checkedAt: new Date("2026-06-13T10:00:00.000Z"),
      runKey: "manual:one",
      manual: true,
    });
    expect(record).toHaveBeenCalledWith(expect.objectContaining({ manual: true }));
  });

  const run = (fetcher: ReturnType<typeof vi.fn>, overrides: Partial<ExecutableHttpCheck> = {}) =>
    new HttpCheckRunner(
      { recordHttpCheckResult: vi.fn().mockResolvedValue(true) },
      { fetch: fetcher as never },
      { confirmationDelayMs: 0 },
    ).runOne(check(overrides), { checkedAt: new Date(), runKey: "run" });
  const redirect = (location: string, status = 302) => new Response(null, { status, headers: { location } });

  it("redacts secrets from failure evidence", async () => {
    const result = await run(vi.fn(async () => new Response("echo secret-token", { status: 500 })), {
      auth: { type: "bearer", token: "secret-token" },
    });
    expect(result.state).toBe("down");
    expect(result.excerpt).toBe("echo [REDACTED]");
  });

  it("does not forward credentials to another origin", async () => {
    const seen: Array<Headers> = [];
    const fetcher = vi.fn(async (_url: string, init: RequestInit) => {
      seen.push(new Headers(init.headers));
      return seen.length === 1 ? redirect("https://other.example/") : new Response("ok");
    });
    const result = await run(fetcher, {
      auth: { type: "bearer", token: "secret-token" },
      secretHeaders: [{ name: "x-api-key", value: "key" }],
    });
    expect(result.state).toBe("healthy");
    expect(seen[0].get("x-api-key")).toBe("key");
    expect(seen[1].get("x-api-key")).toBeNull();
    expect(seen[1].get("authorization")).toBeNull();
  });

  it("refuses redirects to private hosts and endless redirects", async () => {
    await expect(run(vi.fn(async () => redirect("http://169.254.169.254/")))).resolves.toMatchObject({ state: "down", message: expect.stringContaining("public") });
    await expect(run(vi.fn(async () => redirect("/again")))).resolves.toMatchObject({ state: "down", message: expect.stringContaining("redirects") });
  });

  it("never replays a mutating request", async () => {
    const failing = vi.fn(async () => new Response("no", { status: 500 }));
    await run(failing, { method: "POST", body: "{}", bodyType: "json" });
    expect(failing).toHaveBeenCalledTimes(1);
    const crossOrigin = vi.fn(async () => redirect("https://other.example/", 307));
    await expect(run(crossOrigin, { method: "POST" })).resolves.toMatchObject({ state: "down" });
    expect(crossOrigin).toHaveBeenCalledTimes(1);
  });
});

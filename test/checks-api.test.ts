import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import { createChecksRoutes, type ChecksRouteRepository } from "../src/worker/routes/checks";
import type { Env } from "../src/worker/types";

function repository(): ChecksRouteRepository {
  return {
    createHttpCheck: vi.fn().mockResolvedValue({
      id: 8,
      siteId: 2,
      name: "Sandbox checkout",
      url: "https://sandbox.example.com/checkout",
      method: "POST",
    }),
    updateHttpCheck: vi.fn(),
    deleteHttpCheckSecret: vi.fn(),
    getSite: vi.fn().mockResolvedValue({ id: 2 }),
    getHttpCheck: vi.fn().mockResolvedValue({
      id: 8,
      siteId: 2,
      name: "Sandbox checkout",
      url: "https://sandbox.example.com/checkout",
      method: "POST",
      headersJson: "[]",
      assertionsJson: '[{"type":"status","min":200,"max":299,"critical":true}]',
      body: "{}",
      bodyType: "json",
    }),
    saveHttpCheckSecret: vi.fn(),
    getHttpCheckSecret: vi.fn().mockResolvedValue(null),
    recordHttpCheckResult: vi.fn().mockResolvedValue(true),
  };
}

function testApp(repo: ChecksRouteRepository, runCheck = vi.fn()) {
  const app = new Hono<{ Bindings: Env; Variables: { repository: ChecksRouteRepository } }>();
  app.use("*", async (context, next) => {
    context.set("repository", repo);
    await next();
  });
  app.route("/sites/:siteId/checks", createChecksRoutes({ runCheck }));
  return app;
}

const env = {
  ENCRYPTION_KEY: "0123456789abcdef0123456789abcdef",
} as Env;

describe("manual API check routes", () => {
  it("encrypts credentials, omits them from the response, and saves the check", async () => {
    const repo = repository();
    const response = await testApp(repo).request(
      "/sites/2/checks",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          name: "Sandbox checkout",
          url: "https://sandbox.example.com/checkout",
          method: "POST",
          sandboxConfirmed: true,
          auth: { type: "bearer", token: "secret-token" },
          secretHeaders: [{ name: "x-api-key", value: "secret-key" }],
          body: "{}",
          bodyType: "json",
        }),
      },
      env,
    );
    expect(response.status).toBe(201);
    const body = await response.text();
    expect(body).not.toContain("secret-token");
    expect(body).not.toContain("secret-key");
    expect(body).toContain('"credentialsConfigured":true');
    expect(repo.saveHttpCheckSecret).toHaveBeenCalled();
  });

  it("rejects mutating checks without sandbox confirmation", async () => {
    const response = await testApp(repository()).request(
      "/sites/2/checks",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          name: "Production checkout",
          url: "https://shop.example/checkout",
          method: "POST",
        }),
      },
      env,
    );
    expect(response.status).toBe(400);
  });

  it("runs manual tests without creating incident transitions", async () => {
    const runCheck = vi.fn().mockResolvedValue({ state: "healthy", manual: true });
    const response = await testApp(repository(), runCheck).request(
      "/sites/2/checks/8/test",
      { method: "POST" },
      env,
    );
    expect(response.status).toBe(200);
    expect(runCheck).toHaveBeenCalledWith(expect.objectContaining({ id: 8 }), expect.objectContaining({ manual: true }));
  });
});


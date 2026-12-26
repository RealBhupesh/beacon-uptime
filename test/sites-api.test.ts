import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import { createSitesRoutes, type SitesRouteRepository } from "../src/worker/routes/sites";
import type { Env } from "../src/worker/types";

function repository(): SitesRouteRepository {
  return {
    listSites: vi.fn().mockResolvedValue([]),
    createSite: vi.fn().mockResolvedValue({
      id: 4,
      name: "Shop",
      primaryUrl: "https://shop.example/",
      discoveryEnabled: true,
    }),
    getSiteDetail: vi.fn().mockResolvedValue({
      site: { id: 4, name: "Shop", primaryUrl: "https://shop.example/" },
      checks: [],
      discoveryCandidates: [],
      journeys: [],
      incidents: [],
      warnings: [],
      results: [],
    }),
    updateSite: vi.fn(),
    deleteSite: vi.fn(),
    updateHttpCheck: vi.fn().mockResolvedValue({ id: 9, enabled: false }),
    deleteHttpCheck: vi.fn(),
    getCheckResult: vi.fn(),
    listDiscoveryCandidates: vi.fn().mockResolvedValue([]),
  };
}

function testApp(
  repo: SitesRouteRepository,
  discover = vi.fn().mockResolvedValue({ activated: 0 }),
  checkPrimary = vi.fn().mockResolvedValue({ state: "healthy" }),
) {
  const app = new Hono<{ Bindings: Env; Variables: { repository: SitesRouteRepository } }>();
  app.use("*", async (context, next) => {
    context.set("repository", repo);
    await next();
  });
  app.route("/sites", createSitesRoutes({ discover, checkPrimary }));
  return app;
}

describe("sites API", () => {
  it("creates a site and starts discovery immediately", async () => {
    const repo = repository();
    const discover = vi.fn().mockResolvedValue({ found: 2, activated: 2, warnings: [] });
    const checkPrimary = vi.fn().mockResolvedValue({ state: "healthy" });
    const response = await testApp(repo, discover, checkPrimary).request("/sites", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "Shop", primaryUrl: "https://shop.example" }),
    });
    expect(response.status).toBe(201);
    expect(discover).toHaveBeenCalledWith(
      expect.objectContaining({ id: 4, primaryUrl: "https://shop.example/" }),
    );
    expect(checkPrimary).toHaveBeenCalledWith(
      expect.objectContaining({ id: 4, primaryUrl: "https://shop.example/" }),
    );
    await expect(response.json()).resolves.toMatchObject({
      site: { id: 4 },
      firstCheck: { state: "healthy" },
      discovery: { activated: 2 },
    });
  });

  it("returns structured field validation errors", async () => {
    const response = await testApp(repository()).request("/sites", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "", primaryUrl: "http://127.0.0.1" }),
    });
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({ error: "Validation failed", fields: expect.any(Object) });
  });

  it("returns complete site details and manages endpoint controls", async () => {
    const repo = repository();
    const app = testApp(repo);
    expect((await app.request("/sites/4")).status).toBe(200);
    expect(
      (
        await app.request("/sites/4/checks/9/enabled", {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ enabled: false }),
        })
      ).status,
    ).toBe(200);
    expect(repo.updateHttpCheck).toHaveBeenCalledWith(9, { enabled: false });
  });
});

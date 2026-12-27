import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import { createJourneysRoutes, type JourneysRouteRepository } from "../src/worker/routes/journeys";
import type { Env } from "../src/worker/types";

function repository(): JourneysRouteRepository {
  return {
    getSite: vi.fn().mockResolvedValue({ id: 1, sandboxHostsJson: '["sandbox.example.com"]' }),
    listJourneys: vi.fn().mockResolvedValue([]),
    createJourney: vi.fn().mockResolvedValue({ id: 3, siteId: 1, name: "Checkout" }),
    updateJourney: vi.fn(),
    deleteJourney: vi.fn(),
    replaceJourneySteps: vi.fn(),
    saveJourneySecret: vi.fn(),
    deleteJourneySecret: vi.fn(),
    getJourney: vi.fn().mockResolvedValue({
      id: 3,
      siteId: 1,
      name: "Checkout",
      steps: [],
    }),
    getJourneySecret: vi.fn().mockResolvedValue(null),
    recordJourneyResult: vi.fn().mockResolvedValue(true),
    createOperationalWarning: vi.fn(),
  };
}

function app(repo: JourneysRouteRepository, runJourney = vi.fn()) {
  const app = new Hono<{ Bindings: Env; Variables: { repository: JourneysRouteRepository } }>();
  app.use("*", async (context, next) => {
    context.set("repository", repo);
    await next();
  });
  app.route("/sites/:siteId/journeys", createJourneysRoutes({ runJourney }));
  return app;
}

const env = {
  ENCRYPTION_KEY: "0123456789abcdef0123456789abcdef",
} as Env;

describe("journey routes", () => {
  it("creates guided steps and stores secret values encrypted", async () => {
    const repo = repository();
    const response = await app(repo).request(
      "/sites/1/journeys",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          name: "Checkout",
          steps: [
            { type: "navigate", url: "https://sandbox.example.com/checkout" },
            { type: "fill", locator: { strategy: "label", value: "Card" }, secretKey: "card" },
          ],
          secrets: { card: "4242424242424242" },
        }),
      },
      env,
    );
    expect(response.status).toBe(201);
    expect(await response.text()).not.toContain("4242424242424242");
    expect(repo.replaceJourneySteps).toHaveBeenCalled();
    expect(repo.saveJourneySecret).toHaveBeenCalled();
  });

  it("rejects production navigation", async () => {
    const response = await app(repository()).request(
      "/sites/1/journeys",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          name: "Bad journey",
          steps: [{ type: "navigate", url: "https://shop.example.com/checkout" }],
        }),
      },
      env,
    );
    expect(response.status).toBe(400);
  });

  it("manually runs a journey without scheduled incident transitions", async () => {
    const runJourney = vi.fn().mockResolvedValue({ state: "healthy", manual: true });
    const response = await app(repository(), runJourney).request(
      "/sites/1/journeys/3/test",
      { method: "POST" },
      env,
    );
    expect(response.status).toBe(200);
    expect(runJourney).toHaveBeenCalledWith(expect.objectContaining({ id: 3 }), expect.objectContaining({ manual: true }));
  });
});


import { describe, expect, it, vi } from "vitest";
import {
  JourneyRunner,
  type JourneyPage,
  type JourneyRepository,
  type JourneyRunResult,
} from "../src/worker/services/journey-runner";

function repository(): JourneyRepository & { result?: JourneyRunResult } {
  return {
    async recordJourneyResult(input) {
      this.result = input;
      return true;
    },
    async createOperationalWarning() {},
  };
}

function page(): JourneyPage & { actions: string[] } {
  return {
    actions: [],
    async navigate(url) {
      this.actions.push(`navigate:${url}`);
    },
    async click(locator) {
      this.actions.push(`click:${locator.strategy}:${locator.value}`);
    },
    async fill(locator, value) {
      this.actions.push(`fill:${locator.value}:${value}`);
    },
    async select(locator, value) {
      this.actions.push(`select:${locator.value}:${value}`);
    },
    async waitFor(locator) {
      this.actions.push(`wait:${locator.strategy}:${locator.value}`);
    },
    async waitForUrl(value) {
      this.actions.push(`wait-url:${value}`);
    },
    async assertText(value) {
      this.actions.push(`assert-text:${value}`);
    },
    async assertVisible(locator) {
      this.actions.push(`assert-visible:${locator.value}`);
    },
    async assertUrl(value) {
      this.actions.push(`assert-url:${value}`);
    },
    async close() {},
  };
}

describe("JourneyRunner", () => {
  it("executes ordered steps and resolves encrypted secret placeholders", async () => {
    const repo = repository();
    const fakePage = page();
    const runner = new JourneyRunner(repo, {
      openPage: vi.fn().mockResolvedValue(fakePage),
    });
    const result = await runner.run(
      {
        id: 5,
        siteId: 1,
        name: "Checkout",
        sandboxHosts: ["sandbox.example.com"],
        steps: [
          { type: "navigate", url: "https://sandbox.example.com/checkout" },
          { type: "fill", locator: { strategy: "label", value: "Card" }, secretKey: "card" },
          { type: "click", locator: { strategy: "role", value: "button", name: "Pay" } },
          { type: "assertText", value: "Order complete" },
        ],
        secrets: { card: "4242424242424242" },
      },
      { checkedAt: new Date("2026-06-13T10:00:00.000Z"), runKey: "journey:5:hour", manual: false },
    );
    expect(result.state).toBe("healthy");
    expect(fakePage.actions).toEqual([
      "navigate:https://sandbox.example.com/checkout",
      "fill:Card:4242424242424242",
      "click:role:button",
      "assert-text:Order complete",
    ]);
  });

  it("records target step failures as down and platform failures as operational unknown", async () => {
    const targetRepo = repository();
    const targetPage = page();
    targetPage.assertText = vi.fn().mockRejectedValue(new Error("assertion failed"));
    const target = new JourneyRunner(targetRepo, {
      openPage: vi.fn().mockResolvedValue(targetPage),
    });
    await target.run(
      {
        id: 1,
        siteId: 1,
        name: "Target",
        sandboxHosts: ["sandbox.example.com"],
        steps: [{ type: "assertText", value: "Done" }],
        secrets: {},
      },
      { checkedAt: new Date(), runKey: "target", manual: false },
    );
    expect(targetRepo.result).toMatchObject({ state: "down", failedStep: 0 });

    const platformRepo = repository();
    const warning = vi.spyOn(platformRepo, "createOperationalWarning");
    const platform = new JourneyRunner(platformRepo, {
      openPage: vi.fn().mockRejectedValue(new Error("Browser binding unavailable")),
    });
    await platform.run(
      { id: 2, siteId: 1, name: "Platform", sandboxHosts: [], steps: [], secrets: {} },
      { checkedAt: new Date(), runKey: "platform", manual: false },
    );
    expect(platformRepo.result).toMatchObject({ state: "unknown", failedStep: null });
    expect(warning).toHaveBeenCalled();
  });

  const journey = {
    id: 5, siteId: 1, name: "Checkout", sandboxHosts: ["sandbox.example.com"],
    steps: [{ type: "fill" as const, locator: { strategy: "label" as const, value: "Card" }, secretKey: "card" }],
    secrets: { card: "4242424242424242" },
  };
  const options = { checkedAt: new Date("2026-06-13T10:00:00.000Z"), runKey: "j", manual: false };

  it("fails a journey that ends up outside the sandbox", async () => {
    const outside = { ...page(), currentUrl: () => "https://shop.example.com/pay" };
    const result = await new JourneyRunner(repository(), { openPage: async () => outside }).run(journey, options);
    expect(result).toMatchObject({ state: "down", message: expect.stringContaining("left the sandbox") });
  });

  it("redacts secret values quoted in browser errors", async () => {
    const failing = { ...page(), fill: async () => { throw new Error('locator.fill("4242424242424242") failed'); } };
    const result = await new JourneyRunner(repository(), { openPage: async () => failing }).run(journey, options);
    expect(result.message).toBe('locator.fill("[REDACTED]") failed');
  });
});

describe("journey screenshots", () => {
  const journey = {
    id: 3, siteId: 1, name: "Checkout", sandboxHosts: ["sandbox.example.com"],
    steps: [{ type: "assertText" as const, value: "Thanks" }], secrets: { card: "4242" },
  };
  const options = { checkedAt: new Date("2026-06-13T10:00:00Z"), runKey: "k", manual: false };
  const failing = (patch: Partial<JourneyPage>): JourneyPage => ({
    ...page(),
    assertText: async () => { throw new Error("Text not found"); },
    ...patch,
  });
  const run = async (opened: JourneyPage) => {
    const save = vi.fn().mockResolvedValue(12);
    const result = await new JourneyRunner({ ...repository(), saveJourneyEvidence: save }, { openPage: async () => opened }).run(journey, options);
    return { result, save };
  };

  it("keeps a picture of a failed page and passes on what must be covered", async () => {
    const screenshot = vi.fn().mockResolvedValue("aW1hZ2U=");
    const { result, save } = await run(failing({ screenshot, currentUrl: () => "https://sandbox.example.com/pay" }));
    expect(screenshot).toHaveBeenCalledWith(["4242"]);
    expect(save).toHaveBeenCalledWith(expect.objectContaining({ journeyId: 3, runKey: "k", imageBase64: "aW1hZ2U=" }));
    expect(result).toMatchObject({ state: "down", artifactUrl: "/api/evidence/12" });
  });

  it("takes none outside the sandbox or after a success, and survives a failing camera", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const screenshot = vi.fn().mockResolvedValue("x");
    expect((await run(failing({ screenshot, currentUrl: () => "https://bank.example/" }))).result.artifactUrl).toBeNull();
    expect((await run({ ...page(), screenshot })).result.state).toBe("healthy");
    expect(screenshot).not.toHaveBeenCalled();
    const broken = await run(failing({ screenshot: async () => { throw new Error("closed"); } }));
    expect(broken.result).toMatchObject({ state: "down", artifactUrl: null, message: "Text not found" });
  });
});

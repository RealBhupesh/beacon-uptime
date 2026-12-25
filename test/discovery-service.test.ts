import { describe, expect, it, vi } from "vitest";
import { DiscoveryService, type DiscoveryRepository } from "../src/worker/services/discovery-service";

function repository(): DiscoveryRepository & {
  candidates: Array<Record<string, unknown>>;
  checks: Array<Record<string, unknown>>;
  completion?: Record<string, unknown>;
} {
  return {
    candidates: [],
    checks: [],
    async createDiscoveryRun() {
      return { id: 7 };
    },
    async completeDiscoveryRun(_id, input) {
      this.completion = input;
    },
    async upsertDiscoveryCandidate(input) {
      this.candidates.push(input);
    },
    async listDiscoveryCandidates() {
      return [];
    },
    async createHttpCheck(input) {
      this.checks.push(input);
      return { id: this.checks.length, ...input };
    },
  };
}

describe("DiscoveryService", () => {
  it("discovers and automatically activates ranked same-origin endpoints", async () => {
    const repo = repository();
    const fetcher = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/robots.txt")) {
        return new Response("User-agent: *\nSitemap: https://shop.example/sitemap.xml", {
          headers: { "content-type": "text/plain" },
        });
      }
      if (url.endsWith("/sitemap.xml")) {
        return new Response("<urlset><url><loc>https://shop.example/api/health</loc></url></urlset>", {
          headers: { "content-type": "application/xml" },
        });
      }
      if (url.endsWith("/openapi.json")) return new Response("not found", { status: 404 });
      return new Response('<a href="/checkout">Checkout</a>', {
        headers: { "content-type": "text/html" },
      });
    });

    const service = new DiscoveryService(repo, { fetch: fetcher });
    const result = await service.discover({ id: 1, primaryUrl: "https://shop.example/" });

    expect(result.activated).toBeGreaterThanOrEqual(2);
    expect(repo.checks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ url: "https://shop.example/api/health", kind: "discovered" }),
        expect.objectContaining({ url: "https://shop.example/checkout", kind: "discovered" }),
      ]),
    );
  });

  it("retains partial results and warnings when individual sources fail", async () => {
    const repo = repository();
    const service = new DiscoveryService(repo, {
      fetch: vi.fn(async (input: RequestInfo | URL) => {
        if (String(input).endsWith("/robots.txt")) throw new Error("network unavailable");
        return new Response("<a href='/status'>Status</a>", {
          headers: { "content-type": "text/html" },
        });
      }),
    });

    const result = await service.discover({ id: 1, primaryUrl: "https://shop.example/" });
    expect(result.warnings.some((warning) => warning.includes("robots"))).toBe(true);
    expect(repo.completion).toMatchObject({ status: "partial" });
    expect(repo.checks).toHaveLength(1);
  });

  it("does not reactivate suppressed candidates", async () => {
    const repo = repository();
    repo.listDiscoveryCandidates = async () => [
      {
        normalizedUrl: "https://shop.example/status",
        method: "GET",
        decision: "suppressed",
      },
    ];
    const service = new DiscoveryService(repo, {
      fetch: vi.fn(async () =>
        new Response("<a href='/status'>Status</a>", {
          headers: { "content-type": "text/html" },
        }),
      ),
    });

    await service.discover({ id: 1, primaryUrl: "https://shop.example/" });
    expect(repo.checks).toHaveLength(0);
  });

  it("does not create duplicate checks when discovery is rerun", async () => {
    const repo = repository();
    repo.listDiscoveryCandidates = async () => [
      {
        normalizedUrl: "https://shop.example/status",
        method: "GET",
        decision: "active",
      },
    ];
    const service = new DiscoveryService(repo, {
      fetch: vi.fn(async () =>
        new Response("<a href='/status'>Status</a>", {
          headers: { "content-type": "text/html" },
        }),
      ),
    });

    const result = await service.discover({ id: 1, primaryUrl: "https://shop.example/" });
    expect(repo.checks).toHaveLength(0);
    expect(result.activated).toBe(0);
  });

  it("only suggests endpoints that fail anonymously and never follows destructive links", async () => {
    const repo = repository();
    const requested: string[] = [];
    const service = new DiscoveryService(repo, {
      fetch: vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        requested.push(url);
        if (url.endsWith("/api/account")) return new Response("login first", { status: 401 });
        if (url === "https://shop.example/") {
          return new Response("<a href='/api/account'>A</a><a href='/logout'>L</a><a href='/cart?action=remove'>R</a><a href='/'>Home</a>");
        }
        return new Response("", { status: 404 });
      }),
    });
    await service.discover({ id: 1, primaryUrl: "https://shop.example/" });
    expect(repo.checks).toHaveLength(0);
    expect(repo.candidates).toContainEqual(expect.objectContaining({ normalizedUrl: "https://shop.example/api/account", decision: "suggested" }));
    expect(requested.some((url) => /logout|remove/.test(url))).toBe(false);
  });
});

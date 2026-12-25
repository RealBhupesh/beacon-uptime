import {
  extractHtmlCandidates,
  extractOpenApiCandidates,
  isAllowedByRobots,
  parseRobots,
  parseSitemap,
  rankDiscoveryCandidates,
  type DiscoveryCandidate,
  type RobotsRules,
} from "../domain/discovery";
import { discardBody, mapPool, readLimitedBody } from "../domain/http";
import { assertAllowedRedirect, normalizePublicUrl, sameOrigin } from "../domain/targets";

const MAX_REDIRECTS = 3;
const REQUEST_TIMEOUT_MS = 8_000;
const PROBE_CONCURRENCY = 5;
const OPENAPI_PATHS = ["/openapi.json", "/swagger.json", "/api/openapi.json"];

export interface DiscoveryRepository {
  createDiscoveryRun(siteId: number, startedAt?: string): Promise<{ id: number }>;
  completeDiscoveryRun(
    id: number,
    input: {
      status: "completed" | "partial" | "failed";
      candidatesFound: number;
      activatedCount: number;
      warnings: string[];
      completedAt?: string;
    },
  ): Promise<void>;
  upsertDiscoveryCandidate(input: {
    siteId: number;
    normalizedUrl: string;
    method: string;
    source: string;
    confidence: number;
    decision: "active" | "suggested" | "suppressed";
    firstSeenAt: string;
    lastSeenAt: string;
  }): Promise<void>;
  listDiscoveryCandidates(siteId: number): Promise<
    Array<{ normalizedUrl: string; method: string; decision: string }>
  >;
  createHttpCheck(input: {
    siteId: number;
    kind: "discovered";
    name: string;
    url: string;
    method: string;
    assertionsJson: string;
    discoverySource: string;
    confidence: number;
    createdAt: string;
    updatedAt: string;
  }): Promise<unknown>;
}

interface Runtime {
  fetch: typeof fetch;
}

export class DiscoveryService {
  constructor(
    private readonly repository: DiscoveryRepository,
    private readonly runtime: Runtime,
  ) {}

  private async fetchSource(
    url: string,
    primaryUrl: string,
    method = "GET",
  ): Promise<{ url: string; response: Response; body: string }> {
    let current = normalizePublicUrl(url, primaryUrl);
    for (let redirects = 0; redirects <= MAX_REDIRECTS; redirects += 1) {
      const response = await this.runtime.fetch(current, {
        method,
        cache: "no-store",
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        redirect: "manual",
        headers: { "user-agent": "Beacon-Uptime/1.0 (+endpoint-discovery)" },
      });
      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get("location");
        await discardBody(response);
        if (!location) throw new Error(`Redirect from ${current} did not include a location`);
        current = assertAllowedRedirect(current, location, { sameOriginOnly: true });
        continue;
      }
      return { url: current, response, body: await readLimitedBody(response) };
    }
    throw new Error(`Too many redirects while fetching ${url}`);
  }

  /** An endpoint that already fails anonymously (401, 404, 405...) would only raise a false incident. */
  private async respondsHealthily(url: string, method: string, primaryUrl: string): Promise<boolean> {
    try {
      return (await this.fetchSource(url, primaryUrl, method)).response.ok;
    } catch {
      return false;
    }
  }

  async discover(site: { id: number; primaryUrl: string }): Promise<{
    found: number;
    activated: number;
    warnings: string[];
  }> {
    const now = new Date().toISOString();
    const run = await this.repository.createDiscoveryRun(site.id, now);
    const warnings: string[] = [];
    const candidates: DiscoveryCandidate[] = [];
    const openApiUrls = new Set<string>();
    let robots: RobotsRules = { sitemaps: [], disallowed: [] };
    const primary = normalizePublicUrl(site.primaryUrl);

    try {
      try {
        const source = await this.fetchSource("/robots.txt", primary);
        if (source.response.ok) robots = parseRobots(source.body);
      } catch (error) {
        warnings.push(`robots.txt: ${error instanceof Error ? error.message : "fetch failed"}`);
      }

      try {
        const source = await this.fetchSource(primary, primary);
        if (source.response.ok) {
          const html = extractHtmlCandidates(source.body, source.url);
          candidates.push(
            ...html.urls.map((url) => ({ url, method: "GET", source: "html", automatic: true })),
          );
          html.openApiUrls.forEach((url) => openApiUrls.add(url));
        }
      } catch (error) {
        warnings.push(`homepage: ${error instanceof Error ? error.message : "fetch failed"}`);
      }

      const sitemapUrls = new Set<string>(robots.sitemaps);
      sitemapUrls.add(new URL("/sitemap.xml", primary).toString());
      for (const sitemapUrl of [...sitemapUrls].slice(0, 3)) {
        try {
          if (!sameOrigin(sitemapUrl, primary)) continue;
          const source = await this.fetchSource(sitemapUrl, primary);
          if (!source.response.ok) continue;
          candidates.push(
            ...parseSitemap(source.body, source.url).map((url) => ({
              url,
              method: "GET",
              source: "sitemap",
              automatic: true,
            })),
          );
        } catch (error) {
          warnings.push(`sitemap ${sitemapUrl}: ${error instanceof Error ? error.message : "fetch failed"}`);
        }
      }

      for (const path of OPENAPI_PATHS) openApiUrls.add(new URL(path, primary).toString());
      for (const specificationUrl of [...openApiUrls].slice(0, 5)) {
        try {
          const source = await this.fetchSource(specificationUrl, primary);
          if (!source.response.ok) continue;
          const document = JSON.parse(source.body) as unknown;
          candidates.push(...extractOpenApiCandidates(document, source.url));
        } catch (error) {
          if (openApiUrls.has(specificationUrl) && !OPENAPI_PATHS.some((path) => specificationUrl.endsWith(path))) {
            warnings.push(
              `OpenAPI ${specificationUrl}: ${error instanceof Error ? error.message : "parse failed"}`,
            );
          }
        }
      }

      const ranked = rankDiscoveryCandidates(
        candidates.filter((candidate) => isAllowedByRobots(candidate.url, robots)),
        primary,
        10,
      );
      const existing = await this.repository.listDiscoveryCandidates(site.id);
      const suppressed = new Set(
        existing
          .filter((candidate) => candidate.decision === "suppressed")
          .map((candidate) => `${candidate.method} ${candidate.normalizedUrl}`),
      );
      const active = new Set(
        existing
          .filter((candidate) => candidate.decision === "active")
          .map((candidate) => `${candidate.method} ${candidate.normalizedUrl}`),
      );
      // The primary check already covers this exact request.
      active.add(`GET ${primary}`);
      let activated = 0;
      const reachable = await mapPool(ranked, PROBE_CONCURRENCY, async (candidate) => {
        const key = `${candidate.method} ${candidate.url}`;
        return (
          active.has(key) ||
          (!suppressed.has(key) && (await this.respondsHealthily(candidate.url, candidate.method, primary)))
        );
      });

      for (const [index, candidate] of ranked.entries()) {
        const key = `${candidate.method} ${candidate.url}`;
        const decision = suppressed.has(key) ? "suppressed" : reachable[index] ? "active" : "suggested";
        await this.repository.upsertDiscoveryCandidate({
          siteId: site.id,
          normalizedUrl: candidate.url,
          method: candidate.method,
          source: candidate.source,
          confidence: candidate.confidence,
          decision,
          firstSeenAt: now,
          lastSeenAt: now,
        });
        if (decision === "active" && !active.has(key)) {
          await this.repository.createHttpCheck({
            siteId: site.id,
            kind: "discovered",
            name: candidate.label?.trim() || new URL(candidate.url).pathname || candidate.url,
            url: candidate.url,
            method: candidate.method,
            assertionsJson: JSON.stringify([{ type: "status", min: 200, max: 399, critical: true }]),
            discoverySource: candidate.source,
            confidence: candidate.confidence,
            createdAt: now,
            updatedAt: now,
          });
          active.add(key);
          activated += 1;
        }
      }

      const unsafeSuggestions = candidates.filter((candidate) => !candidate.automatic);
      for (const candidate of unsafeSuggestions.slice(0, 25)) {
        await this.repository.upsertDiscoveryCandidate({
          siteId: site.id,
          normalizedUrl: candidate.url,
          method: candidate.method,
          source: candidate.source,
          confidence: Math.min(100, candidate.confidence ?? 50),
          decision: "suggested",
          firstSeenAt: now,
          lastSeenAt: now,
        });
      }

      await this.repository.completeDiscoveryRun(run.id, {
        status: warnings.length ? "partial" : "completed",
        candidatesFound: ranked.length + unsafeSuggestions.length,
        activatedCount: activated,
        warnings,
      });
      return { found: ranked.length + unsafeSuggestions.length, activated, warnings };
    } catch (error) {
      warnings.push(error instanceof Error ? error.message : "Discovery failed");
      await this.repository.completeDiscoveryRun(run.id, {
        status: "failed",
        candidatesFound: 0,
        activatedCount: 0,
        warnings,
      });
      return { found: 0, activated: 0, warnings };
    }
  }
}

import { normalizePublicUrl, sameOrigin } from "./targets";

export interface DiscoveryCandidate {
  url: string;
  method: string;
  source: string;
  automatic: boolean;
  confidence?: number;
  label?: string;
}

export interface RobotsRules {
  sitemaps: string[];
  disallowed: string[];
}

function decodeEntities(value: string): string {
  return value
    .replaceAll("&amp;", "&")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&#39;", "'");
}

function attribute(tag: string, name: string): string | null {
  const match = tag.match(new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, "i"));
  return match ? decodeEntities(match[1] ?? match[2] ?? match[3] ?? "") : null;
}

export function extractHtmlCandidates(
  html: string,
  baseUrl: string,
): { urls: string[]; openApiUrls: string[] } {
  const urls = new Set<string>();
  const openApiUrls = new Set<string>();
  const origin = new URL(normalizePublicUrl(baseUrl)).origin;
  const tags = html.match(/<(?:a|form|link)\b[^>]*>/gi) ?? [];

  for (const tag of tags) {
    const lower = tag.toLowerCase();
    const rawUrl = lower.startsWith("<form") ? attribute(tag, "action") : attribute(tag, "href");
    if (!rawUrl || rawUrl.startsWith("#") || rawUrl.startsWith("mailto:") || rawUrl.startsWith("javascript:")) {
      continue;
    }
    try {
      const normalized = normalizePublicUrl(rawUrl, baseUrl);
      if (new URL(normalized).origin !== origin) continue;
      if (lower.startsWith("<link")) {
        const rel = attribute(tag, "rel")?.toLowerCase() ?? "";
        const type = attribute(tag, "type")?.toLowerCase() ?? "";
        if (
          rel.includes("service-desc") ||
          rel.includes("alternate") && (type.includes("openapi") || type.includes("json")) ||
          /(?:openapi|swagger).*\.(?:json|ya?ml)$/i.test(new URL(normalized).pathname)
        ) {
          openApiUrls.add(normalized);
          continue;
        }
      }
      urls.add(normalized);
    } catch {
      // Ignore malformed and non-public links.
    }
  }

  return { urls: [...urls], openApiUrls: [...openApiUrls] };
}

export function parseRobots(text: string): RobotsRules {
  const sitemaps: string[] = [];
  const disallowed: string[] = [];
  let applies = false;

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, "").trim();
    if (!line) continue;
    const separator = line.indexOf(":");
    if (separator < 0) continue;
    const field = line.slice(0, separator).trim().toLowerCase();
    const value = line.slice(separator + 1).trim();
    if (field === "user-agent") {
      applies = value === "*" || value.toLowerCase().includes("beacon");
    } else if (field === "disallow" && applies && value) {
      disallowed.push(value);
    } else if (field === "sitemap" && value) {
      sitemaps.push(value);
    }
  }

  return { sitemaps, disallowed };
}

export function isAllowedByRobots(url: string, rules: RobotsRules): boolean {
  const path = `${new URL(url).pathname}${new URL(url).search}`;
  return !rules.disallowed.some((prefix) => prefix !== "" && path.startsWith(prefix));
}

export function parseSitemap(xml: string, baseUrl: string): string[] {
  const urls = new Set<string>();
  for (const match of xml.matchAll(/<loc\b[^>]*>([\s\S]*?)<\/loc>/gi)) {
    try {
      urls.add(normalizePublicUrl(decodeEntities(match[1].trim()), baseUrl));
    } catch {
      // Ignore malformed sitemap entries.
    }
  }
  return [...urls];
}

function serverBase(document: Record<string, unknown>, sourceUrl: string): string {
  const servers = document.servers;
  if (Array.isArray(servers)) {
    const first = servers.find(
      (server): server is { url: string } =>
        Boolean(server && typeof server === "object" && typeof (server as { url?: unknown }).url === "string"),
    );
    if (first) {
      try {
        return normalizePublicUrl(first.url, sourceUrl);
      } catch {
        // Fall back to the specification origin.
      }
    }
  }
  return new URL(sourceUrl).origin;
}

export function extractOpenApiCandidates(
  document: unknown,
  sourceUrl: string,
): DiscoveryCandidate[] {
  if (!document || typeof document !== "object") return [];
  const record = document as Record<string, unknown>;
  const paths = record.paths;
  if (!paths || typeof paths !== "object") return [];
  const base = serverBase(record, sourceUrl);
  const safe = new Set(["get", "head", "options"]);
  const methods = ["get", "head", "options", "post", "put", "patch", "delete"];
  const candidates: DiscoveryCandidate[] = [];

  for (const [path, item] of Object.entries(paths as Record<string, unknown>)) {
    if (!item || typeof item !== "object" || path.includes("{")) continue;
    for (const method of methods) {
      const operation = (item as Record<string, unknown>)[method];
      if (!operation || typeof operation !== "object") continue;
      try {
        const url = normalizePublicUrl(path, base.endsWith("/") ? base : `${base}/`);
        if (!sameOrigin(url, sourceUrl)) continue;
        const details = operation as Record<string, unknown>;
        candidates.push({
          url,
          method: method.toUpperCase(),
          source: "openapi",
          automatic: safe.has(method),
          label: typeof details.summary === "string" ? details.summary : undefined,
        });
      } catch {
        // Ignore malformed or cross-origin operations.
      }
    }
  }
  return candidates;
}

// Following these with a scheduled GET could end sessions or change data on badly behaved sites.
const UNSAFE_LINK = /(?:log|sign)[-_]?(?:out|off)|unsubscribe|delete|remove|destroy|add[-_]to[-_]cart/i;

export function isSafeAutomaticTarget(url: string): boolean {
  const { pathname, search } = new URL(url);
  return !UNSAFE_LINK.test(pathname + search);
}

function score(candidate: DiscoveryCandidate): number {
  const value = `${candidate.url} ${candidate.label ?? ""}`.toLowerCase();
  let result = candidate.source === "openapi" ? 50 : candidate.source === "sitemap" ? 25 : 10;
  if (/(?:health|ready|readiness|live|liveness|status|ping)/.test(value)) result += 100;
  if (/(?:api|auth|account|cart|checkout|payment)/.test(value)) result += 60;
  if (new URL(candidate.url).pathname === "/") result -= 20;
  if (candidate.method === "HEAD" || candidate.method === "OPTIONS") result -= 5;
  return result;
}

export function rankDiscoveryCandidates(
  input: DiscoveryCandidate[],
  primaryUrl: string,
  limit = 10,
): Array<DiscoveryCandidate & { confidence: number }> {
  const primary = normalizePublicUrl(primaryUrl);
  const deduped = new Map<string, DiscoveryCandidate>();
  for (const candidate of input) {
    try {
      const url = normalizePublicUrl(candidate.url, primary);
      if (!sameOrigin(url, primary)) continue;
      const key = `${candidate.method.toUpperCase()} ${url}`;
      const normalized = { ...candidate, url, method: candidate.method.toUpperCase() };
      const existing = deduped.get(key);
      if (!existing || score(normalized) > score(existing)) deduped.set(key, normalized);
    } catch {
      // Ignore malformed candidates.
    }
  }
  return [...deduped.values()]
    .filter((candidate) => candidate.automatic && isSafeAutomaticTarget(candidate.url))
    .map((candidate) => ({ ...candidate, confidence: Math.min(100, Math.max(1, score(candidate))) }))
    .sort((left, right) => right.confidence - left.confidence || left.url.localeCompare(right.url))
    .slice(0, limit);
}


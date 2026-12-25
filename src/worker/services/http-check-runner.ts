import {
  evaluateApiResponse,
  redactSensitive,
  type ApiAssertion,
  type ApiAuth,
  type HttpMethod,
} from "../domain/api-checks";
import { discardBody, mapPool, readLimitedBody } from "../domain/http";
import { assertAllowedRedirect, normalizePublicUrl, sameOrigin } from "../domain/targets";

const DEFAULT_TIMEOUT_MS = 10_000;
const CONCURRENCY = 5;
const MAX_REDIRECTS = 5;
const CONFIRMATION_DELAY_MS = 2_000;
const SAFE_METHODS = ["GET", "HEAD", "OPTIONS"];

export interface ExecutableHttpCheck {
  id: number;
  siteId: number;
  name: string;
  url: string;
  method: HttpMethod;
  headers: Array<{ name: string; value: string }>;
  secretHeaders: Array<{ name: string; value: string }>;
  auth: ApiAuth;
  body: string | null;
  bodyType: "json" | "text" | "form" | null;
  assertions: ApiAssertion[];
}

export interface HttpCheckResult {
  checkId: number;
  checkedAt: string;
  runKey: string;
  manual: boolean;
  state: "healthy" | "degraded" | "down" | "unknown";
  reason: string;
  message: string;
  statusCode: number | null;
  latencyMs: number;
  assertionsJson: string;
  excerpt: string | null;
}

interface Repository {
  recordHttpCheckResult(result: HttpCheckResult): Promise<boolean>;
}

interface Runtime {
  fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response>;
  now?: () => number;
}

function authorization(auth: ApiAuth): string | null {
  if (auth.type === "bearer") return `Bearer ${auth.token}`;
  if (auth.type === "basic") {
    const bytes = new TextEncoder().encode(`${auth.username}:${auth.password}`);
    let binary = "";
    for (const byte of bytes) binary += String.fromCharCode(byte);
    return `Basic ${btoa(binary)}`;
  }
  return null;
}

function secretValues(check: ExecutableHttpCheck): string[] {
  const values = check.secretHeaders.map((header) => header.value);
  if (check.auth.type === "bearer") values.push(check.auth.token);
  if (check.auth.type === "basic") values.push(check.auth.username, check.auth.password);
  return values.filter(Boolean);
}

function requestHeaders(check: ExecutableHttpCheck, includeSecrets: boolean): Headers {
  const headers = new Headers();
  for (const header of check.headers) headers.set(header.name, header.value);
  if (includeSecrets) {
    for (const header of check.secretHeaders) headers.set(header.name, header.value);
    const auth = authorization(check.auth);
    if (auth) headers.set("authorization", auth);
  }
  headers.set("user-agent", "Beacon-Uptime/2.0");
  return headers;
}

export class HttpCheckRunner {
  private readonly timeoutMs: number;
  private readonly confirmationDelayMs: number;

  constructor(
    private readonly repository: Repository,
    private readonly runtime: Runtime,
    options: { timeoutMs?: number; confirmationDelayMs?: number } = {},
  ) {
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.confirmationDelayMs = options.confirmationDelayMs ?? CONFIRMATION_DELAY_MS;
  }

  private now(): number {
    return this.runtime.now?.() ?? Date.now();
  }

  /** Follows redirects by hand so private targets are refused and credentials never leave the origin. */
  private async request(check: ExecutableHttpCheck, signal: AbortSignal): Promise<Response> {
    const origin = normalizePublicUrl(check.url);
    let url = origin;
    let method: string = check.method;
    let body = ["GET", "HEAD"].includes(method) ? null : check.body;
    for (let redirects = 0; redirects <= MAX_REDIRECTS; redirects += 1) {
      const headers = requestHeaders(check, sameOrigin(origin, url));
      if (body && !headers.has("content-type")) {
        if (check.bodyType === "json") headers.set("content-type", "application/json");
        if (check.bodyType === "form") headers.set("content-type", "application/x-www-form-urlencoded");
      }
      const response = await this.runtime.fetch(url, {
        method,
        headers,
        body: body ?? undefined,
        redirect: "manual",
        cache: "no-store",
        signal,
      });
      const location = response.headers.get("location");
      if (![301, 302, 303, 307, 308].includes(response.status) || !location) return response;
      await discardBody(response);
      const target = assertAllowedRedirect(url, location);
      const changesMethod =
        (response.status === 303 && method !== "HEAD") ||
        ([301, 302].includes(response.status) && method === "POST");
      if (changesMethod) {
        method = "GET";
        body = null;
      }
      if (!SAFE_METHODS.includes(method) && !sameOrigin(origin, target)) {
        throw new Error("Refused to replay a mutating request on another origin");
      }
      url = target;
    }
    throw new Error(`Stopped after ${MAX_REDIRECTS} redirects`);
  }

  private async attempt(
    check: ExecutableHttpCheck,
    options: { checkedAt: Date; runKey: string; manual?: boolean },
  ): Promise<HttpCheckResult> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.timeoutMs);
    const started = this.now();
    const base = {
      checkId: check.id,
      checkedAt: options.checkedAt.toISOString(),
      runKey: options.runKey,
      manual: options.manual ?? false,
    };
    const secrets = secretValues(check);
    try {
      const response = await this.request(check, controller.signal);
      const body = check.method === "HEAD" ? "" : await readLimitedBody(response);
      const latencyMs = Math.max(0, this.now() - started);
      const evaluation = evaluateApiResponse(
        { status: response.status, latencyMs, headers: response.headers, body },
        check.assertions,
      );
      const redacted = redactSensitive(evaluation, secrets);
      const healthy = evaluation.state === "healthy";
      return {
        ...base,
        state: evaluation.state,
        reason: healthy ? "healthy" : "assertion_failed",
        message: redacted.message,
        statusCode: response.status,
        latencyMs,
        // A healthy row is written every minute per check; only keep evidence worth reading.
        assertionsJson: healthy && !base.manual ? "[]" : JSON.stringify(redacted.assertions),
        excerpt: healthy && !base.manual ? null : redacted.excerpt,
      };
    } catch (error) {
      const timedOut = controller.signal.aborted;
      return {
        ...base,
        state: "down",
        reason: timedOut ? "timeout" : "network_error",
        message: timedOut
          ? `Request timed out after ${this.timeoutMs} ms`
          : redactSensitive(error instanceof Error ? error.message : "Network error", secrets),
        statusCode: null,
        latencyMs: Math.max(0, this.now() - started),
        assertionsJson: "[]",
        excerpt: null,
      };
    } finally {
      clearTimeout(timeout);
    }
  }

  async runOne(
    check: ExecutableHttpCheck,
    options: { checkedAt: Date; runKey: string; manual?: boolean },
  ): Promise<HttpCheckResult> {
    let result = await this.attempt(check, options);
    // One dropped packet should not page anyone: a scheduled failure must repeat before it counts.
    // Mutating requests are never replayed.
    if (result.state === "down" && !options.manual && SAFE_METHODS.includes(check.method)) {
      await new Promise((resolve) => setTimeout(resolve, this.confirmationDelayMs));
      result = await this.attempt(check, options);
    }
    await this.repository.recordHttpCheckResult(result);
    return result;
  }

  async runMany(checks: ExecutableHttpCheck[], checkedAt: Date): Promise<HttpCheckResult[]> {
    return mapPool(checks, CONCURRENCY, (check) =>
      this.runOne(check, {
        checkedAt,
        runKey: `check:${check.id}:${checkedAt.toISOString().slice(0, 16)}`,
      }),
    );
  }
}

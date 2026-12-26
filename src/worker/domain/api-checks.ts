import { z } from "zod";
import { MAX_BODY_BYTES } from "./http";
import { normalizePublicUrl } from "./targets";

export type HttpMethod = "GET" | "HEAD" | "OPTIONS" | "POST" | "PUT" | "PATCH" | "DELETE";
export type ApiAuth =
  | { type: "none" }
  | { type: "bearer"; token: string }
  | { type: "basic"; username: string; password: string };

export type ApiAssertion =
  | { type: "status"; min: number; max: number; critical: boolean }
  | { type: "latency"; maxMs: number; critical: boolean }
  | { type: "header"; name: string; value?: string; critical: boolean }
  | { type: "text"; value: string; critical: boolean }
  | { type: "json"; path: string; value: unknown; critical: boolean };

export interface ApiCheckInput {
  name: string;
  url: string;
  method?: HttpMethod | string;
  headers?: Array<{ name: string; value: string }>;
  secretHeaders?: Array<{ name: string; value: string }>;
  auth?: ApiAuth;
  body?: string | null;
  bodyType?: "json" | "text" | "form" | null;
  sandboxConfirmed?: boolean;
  assertions?: ApiAssertion[];
}

export interface ValidatedApiCheck extends Omit<ApiCheckInput, "method" | "url" | "name"> {
  name: string;
  url: string;
  method: HttpMethod;
  sandboxConfirmed: boolean;
  auth: ApiAuth;
  headers: Array<{ name: string; value: string }>;
  secretHeaders: Array<{ name: string; value: string }>;
  assertions: ApiAssertion[];
}

export interface AssertionResult {
  type: ApiAssertion["type"];
  critical: boolean;
  passed: boolean;
  message: string;
}

export interface ApiEvaluation {
  ok: boolean;
  state: "healthy" | "degraded" | "down";
  assertions: AssertionResult[];
  message: string;
  excerpt: string;
}

const SAFE_METHODS = new Set<HttpMethod>(["GET", "HEAD", "OPTIONS"]);
const METHODS = new Set<HttpMethod>(["GET", "HEAD", "OPTIONS", "POST", "PUT", "PATCH", "DELETE"]);
const SENSITIVE_KEYS = /authorization|password|passwd|token|secret|api[-_]?key|cookie/i;

const headerSchema = z.object({
  name: z
    .string()
    .trim()
    .regex(/^[!#$%&'*+.^_`|~0-9a-z-]+$/i, "Headers must have valid single-line names and values"),
  value: z.string().max(8192).regex(/^[^\r\n\0]*$/, "Headers must have valid single-line names and values"),
});

// Stored definitions are replayed by the scheduler every minute, so malformed shapes must stop here.
const apiCheckSchema = z.object({
  name: z.string().trim().min(1, "Check name is required").max(80, "Check name must be at most 80 characters"),
  url: z.string().max(2048),
  method: z.string().optional(),
  headers: z.array(headerSchema).max(30).optional(),
  secretHeaders: z.array(headerSchema).max(30).optional(),
  auth: z
    .discriminatedUnion("type", [
      z.object({ type: z.literal("none") }),
      z.object({ type: z.literal("bearer"), token: z.string().min(1).max(8192).regex(/^[\x20-\x7e]+$/) }),
      z.object({ type: z.literal("basic"), username: z.string().max(1024), password: z.string().max(1024) }),
    ])
    .optional(),
  body: z.string().max(64 * 1024).nullish(),
  bodyType: z.enum(["json", "text", "form"]).nullish(),
  sandboxConfirmed: z.boolean().optional(),
  assertions: z
    .array(
      z.discriminatedUnion("type", [
        z.object({
          type: z.literal("status"),
          min: z.number().int().min(100).max(599),
          max: z.number().int().min(100).max(599),
          critical: z.boolean(),
        }),
        z.object({ type: z.literal("latency"), maxMs: z.number().int().min(1).max(60_000), critical: z.boolean() }),
        z.object({
          type: z.literal("header"),
          name: headerSchema.shape.name,
          value: z.string().max(1024).optional(),
          critical: z.boolean(),
        }),
        z.object({ type: z.literal("text"), value: z.string().min(1).max(500), critical: z.boolean() }),
        z.object({
          type: z.literal("json"),
          path: z.string().min(1).max(200),
          value: z.json(),
          critical: z.boolean(),
        }),
      ]),
    )
    .min(1, "At least one assertion is required")
    .max(20)
    .optional(),
});

export function validateApiCheckInput(raw: ApiCheckInput): ValidatedApiCheck {
  const parsed = apiCheckSchema.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const field = issue.path.join(".");
    throw new Error(field ? `${field}: ${issue.message}` : issue.message);
  }
  const input = parsed.data;
  const method = (input.method ?? "GET").toUpperCase() as HttpMethod;
  if (!METHODS.has(method)) throw new Error("Unsupported HTTP method");
  if (!SAFE_METHODS.has(method) && !input.sandboxConfirmed) {
    throw new Error("Mutating API checks require sandbox confirmation");
  }

  return {
    name: input.name,
    url: normalizePublicUrl(input.url),
    method,
    sandboxConfirmed: Boolean(input.sandboxConfirmed),
    auth: input.auth ?? { type: "none" },
    headers: input.headers ?? [],
    secretHeaders: input.secretHeaders ?? [],
    body: input.body ?? null,
    bodyType: input.bodyType ?? null,
    assertions: input.assertions ?? [{ type: "status", min: 200, max: 399, critical: true }],
  };
}

function jsonPathValue(value: unknown, path: string): unknown {
  return path.split(".").filter(Boolean).reduce<unknown>((current, part) => {
    if (current === null || typeof current !== "object") return undefined;
    if (Array.isArray(current) && /^\d+$/.test(part)) return current[Number(part)];
    return (current as Record<string, unknown>)[part];
  }, value);
}

function assertionResult(assertion: ApiAssertion, input: {
  status: number;
  latencyMs: number;
  headers: Headers;
  body: string;
}): AssertionResult {
  switch (assertion.type) {
    case "status": {
      const passed = input.status >= assertion.min && input.status <= assertion.max;
      return {
        type: assertion.type,
        critical: assertion.critical,
        passed,
        message: passed ? `HTTP ${input.status}` : `Expected HTTP ${assertion.min}-${assertion.max}, received ${input.status}`,
      };
    }
    case "latency": {
      const passed = input.latencyMs <= assertion.maxMs;
      return {
        type: assertion.type,
        critical: assertion.critical,
        passed,
        message: passed ? `${input.latencyMs} ms` : `Latency ${input.latencyMs} ms exceeded ${assertion.maxMs} ms`,
      };
    }
    case "header": {
      const actual = input.headers.get(assertion.name);
      const passed = actual !== null && (assertion.value === undefined || actual === assertion.value);
      return {
        type: assertion.type,
        critical: assertion.critical,
        passed,
        message: passed ? `Header ${assertion.name} matched` : `Header ${assertion.name} did not match`,
      };
    }
    case "text": {
      const limited = input.body.slice(0, MAX_BODY_BYTES);
      const passed = limited.toLocaleLowerCase().includes(assertion.value.toLocaleLowerCase());
      return {
        type: assertion.type,
        critical: assertion.critical,
        passed,
        message: passed ? "Expected text found" : `Expected text "${assertion.value}" was not found`,
      };
    }
    case "json": {
      let actual: unknown;
      try {
        actual = jsonPathValue(JSON.parse(input.body.slice(0, MAX_BODY_BYTES)), assertion.path);
      } catch {
        actual = undefined;
      }
      const passed = JSON.stringify(actual) === JSON.stringify(assertion.value);
      return {
        type: assertion.type,
        critical: assertion.critical,
        passed,
        message: passed ? `JSON ${assertion.path} matched` : `JSON ${assertion.path} did not match`,
      };
    }
  }
}

export function evaluateApiResponse(
  input: { status: number; latencyMs: number; headers: Headers; body: string },
  assertions: ApiAssertion[],
): ApiEvaluation {
  const results = assertions.map((assertion) => assertionResult(assertion, input));
  const criticalFailure = results.find((result) => !result.passed && result.critical);
  const noncriticalFailure = results.find((result) => !result.passed);
  const state = criticalFailure ? "down" : noncriticalFailure ? "degraded" : "healthy";
  return {
    ok: state === "healthy",
    state,
    assertions: results,
    message: criticalFailure?.message ?? noncriticalFailure?.message ?? "Healthy",
    excerpt: input.body.slice(0, 1000),
  };
}

function redactString(value: string, secrets: string[]): string {
  return secrets
    .filter(Boolean)
    .sort((left, right) => right.length - left.length)
    .reduce((current, secret) => current.split(secret).join("[REDACTED]"), value);
}

export function redactSensitive<T>(value: T, secrets: string[] = []): T {
  const visit = (current: unknown, key?: string): unknown => {
    if (key && SENSITIVE_KEYS.test(key)) return "[REDACTED]";
    if (typeof current === "string") return redactString(current, secrets);
    if (Array.isArray(current)) return current.map((entry) => visit(entry));
    if (current && typeof current === "object") {
      return Object.fromEntries(
        Object.entries(current as Record<string, unknown>).map(([entryKey, entryValue]) => [
          entryKey,
          visit(entryValue, entryKey),
        ]),
      );
    }
    return current;
  };
  return visit(value) as T;
}

const SENSITIVE_PAIR =
  /(["']?[\w-]*(?:authorization|password|passwd|token|secret|api[-_]?key|cookie)[\w-]*["']?\s*[:=]\s*)("[^"]*"?|'[^']*'?|[^\s,;&<>}]+)/gi;

/**
 * The start of a response, for diagnosing a failure. Secrets are removed before it is cut, because a
 * credential split by the cut would no longer be recognised.
 */
export function responseExcerpt(body: string, secrets: string[] = [], limit = 1000): string {
  let text: string;
  try {
    const parsed: unknown = JSON.parse(body);
    text = typeof parsed === "object" && parsed !== null ? JSON.stringify(redactSensitive(parsed, secrets)) : body;
  } catch {
    text = body;
  }
  return redactString(text, secrets)
    // The pattern only needs to see what is kept, and would be slow on a megabyte of text.
    .slice(0, limit + 200)
    .replace(SENSITIVE_PAIR, (_match, name: string, value: string) => {
      const quote = /^["']/.exec(value)?.[0] ?? "";
      return `${name}${quote}[REDACTED]${quote}`;
    })
    .slice(0, limit);
}

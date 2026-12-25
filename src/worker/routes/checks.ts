import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import {
  validateApiCheckInput,
  type ApiAssertion,
  type ApiAuth,
} from "../domain/api-checks";
import {
  decryptSecretJson,
  encryptSecretJson,
  importEncryptionKey,
  type SecretEnvelope,
} from "../domain/crypto";
import { encryptionConfigured } from "../domain/config";
import {
  HttpCheckRunner,
  type ExecutableHttpCheck,
  type HttpCheckResult,
} from "../services/http-check-runner";
import { sameOrigin } from "../domain/targets";
import type { Env } from "../types";
import { parseId } from "./params";

export interface ChecksRouteRepository {
  createHttpCheck(input: Record<string, unknown>): Promise<{ id: number; [key: string]: unknown }>;
  updateHttpCheck(id: number, input: Record<string, unknown>): Promise<unknown>;
  getHttpCheck(id: number): Promise<{
    id: number;
    siteId: number;
    name: string;
    url: string;
    method: string;
    headersJson: string;
    assertionsJson: string;
    body: string | null;
    bodyType: string | null;
    [key: string]: unknown;
  } | null | undefined>;
  saveHttpCheckSecret(checkId: number, envelopeJson: string, keyVersion?: number): Promise<void>;
  getHttpCheckSecret(checkId: number): Promise<{ envelopeJson: string } | null | undefined>;
  deleteHttpCheckSecret(checkId: number): Promise<void>;
  getSite(id: number): Promise<unknown>;
  recordHttpCheckResult(input: HttpCheckResult): Promise<boolean>;
}

type RouteContext = {
  Bindings: Env;
  Variables: { repository: ChecksRouteRepository };
};

interface Dependencies {
  runCheck?: (
    check: ExecutableHttpCheck,
    options: { checkedAt: Date; runKey: string; manual: true },
  ) => Promise<unknown>;
}

interface CheckSecrets {
  auth: ApiAuth;
  secretHeaders: Array<{ name: string; value: string }>;
}

/** Encrypts before anything is written, so a missing key never leaves a half-configured check behind. */
async function sealSecrets(env: Env, secrets: CheckSecrets): Promise<SecretEnvelope | null> {
  if (secrets.auth.type === "none" && secrets.secretHeaders.length === 0) return null;
  if (!encryptionConfigured(env)) {
    throw new Error("Set an ENCRYPTION_KEY of at least 32 characters before saving credentials");
  }
  return encryptSecretJson(secrets, await importEncryptionKey(env.ENCRYPTION_KEY!));
}

async function executableCheck(
  repository: ChecksRouteRepository,
  env: Env,
  checkId: number,
): Promise<ExecutableHttpCheck> {
  const check = await repository.getHttpCheck(checkId);
  if (!check) throw new HTTPException(404, { message: "Check not found" });
  let secrets: { auth: ApiAuth; secretHeaders: Array<{ name: string; value: string }> } = {
    auth: { type: "none" },
    secretHeaders: [],
  };
  const stored = await repository.getHttpCheckSecret(checkId);
  if (stored) {
    if (!env.ENCRYPTION_KEY) throw new Error("ENCRYPTION_KEY is required to run authenticated checks");
    const key = await importEncryptionKey(env.ENCRYPTION_KEY);
    secrets = await decryptSecretJson(JSON.parse(stored.envelopeJson) as SecretEnvelope, key);
  }
  return {
    id: check.id,
    siteId: check.siteId,
    name: check.name,
    url: check.url,
    method: check.method as ExecutableHttpCheck["method"],
    headers: JSON.parse(check.headersJson) as Array<{ name: string; value: string }>,
    secretHeaders: secrets.secretHeaders,
    auth: secrets.auth,
    body: check.body,
    bodyType: check.bodyType as ExecutableHttpCheck["bodyType"],
    assertions: JSON.parse(check.assertionsJson) as ApiAssertion[],
  };
}

export function createChecksRoutes(dependencies: Dependencies = {}) {
  const routes = new Hono<RouteContext>();

  routes.post("/", async (context) => {
    try {
      const siteId = parseId(context.req.param("siteId"));
      const input = validateApiCheckInput(await context.req.json());
      if (!(await context.var.repository.getSite(siteId))) {
        return context.json({ error: "Site not found" }, 404);
      }
      const envelope = await sealSecrets(context.env, input);
      const now = new Date().toISOString();
      const check = await context.var.repository.createHttpCheck({
        siteId,
        kind: "manual",
        name: input.name,
        url: input.url,
        method: input.method,
        headersJson: JSON.stringify(input.headers),
        body: input.body ?? null,
        bodyType: input.bodyType ?? null,
        assertionsJson: JSON.stringify(input.assertions),
        createdAt: now,
        updatedAt: now,
      });
      if (envelope) {
        await context.var.repository.saveHttpCheckSecret(check.id, JSON.stringify(envelope), envelope.version);
      }
      return context.json({ check, credentialsConfigured: envelope !== null }, 201);
    } catch (error) {
      if (error instanceof HTTPException) throw error;
      return context.json({ error: error instanceof Error ? error.message : "Invalid API check" }, 400);
    }
  });

  routes.put("/:checkId", async (context) => {
    try {
      const checkId = parseId(context.req.param("checkId"));
      const body = await context.req.json();
      const input = validateApiCheckInput(body);
      const current = await context.var.repository.getHttpCheck(checkId);
      if (!current || current.siteId !== parseId(context.req.param("siteId")) || current.kind !== "manual") {
        return context.json({ error: "API test not found" }, 404);
      }
      const replacesCredentials = "auth" in body || "secretHeaders" in body;
      if (
        !replacesCredentials &&
        !sameOrigin(current.url, input.url) &&
        (await context.var.repository.getHttpCheckSecret(checkId))
      ) {
        // Otherwise saved credentials would be sent to a host they were never entered for.
        return context.json({ error: "Enter the credentials again to use them with a different host" }, 400);
      }
      const envelope = await sealSecrets(context.env, input);
      const check = await context.var.repository.updateHttpCheck(checkId, {
        name: input.name,
        url: input.url,
        method: input.method,
        headersJson: JSON.stringify(input.headers),
        body: input.body ?? null,
        bodyType: input.bodyType ?? null,
        assertionsJson: JSON.stringify(input.assertions),
      });
      if (!check) return context.json({ error: "Check not found" }, 404);
      if (envelope) {
        await context.var.repository.saveHttpCheckSecret(checkId, JSON.stringify(envelope), envelope.version);
      } else if (replacesCredentials) {
        // Explicitly submitted empty credentials remove the stored ones; omitting them keeps them.
        await context.var.repository.deleteHttpCheckSecret(checkId);
      }
      const credentialsConfigured = Boolean(await context.var.repository.getHttpCheckSecret(checkId));
      return context.json({ check, credentialsConfigured });
    } catch (error) {
      if (error instanceof HTTPException) throw error;
      return context.json({ error: error instanceof Error ? error.message : "Invalid API check" }, 400);
    }
  });

  routes.post("/:checkId/test", async (context) => {
    try {
      const check = await executableCheck(
        context.var.repository,
        context.env,
        parseId(context.req.param("checkId")),
      );
      const options = {
        checkedAt: new Date(),
        runKey: `manual:${check.id}:${crypto.randomUUID()}`,
        manual: true as const,
      };
      const runCheck =
        dependencies.runCheck ??
        ((target: ExecutableHttpCheck, runOptions: typeof options) =>
          new HttpCheckRunner(
            context.var.repository,
            { fetch: (request, init) => fetch(request, init) },
          ).runOne(target, runOptions));
      return context.json(await runCheck(check, options));
    } catch (error) {
      if (error instanceof HTTPException) throw error;
      return context.json({ error: error instanceof Error ? error.message : "Unable to test check" }, 400);
    }
  });

  return routes;
}

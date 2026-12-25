import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import type { BrowserWorker } from "@cloudflare/playwright";
import {
  validateJourneyInput,
  type JourneyStep,
} from "../domain/journeys";
import {
  decryptSecretJson,
  encryptSecretJson,
  importEncryptionKey,
  type SecretEnvelope,
} from "../domain/crypto";
import { encryptionConfigured } from "../domain/config";
import {
  JourneyRunner,
  openCloudflareJourneyPage,
  type ExecutableJourney,
  type JourneyRunResult,
} from "../services/journey-runner";
import type { Env } from "../types";
import { parseId, readEnabled } from "./params";

export interface JourneysRouteRepository {
  getSite(id: number): Promise<{ sandboxHostsJson: string } | null | undefined>;
  listJourneys(siteId: number): Promise<unknown[]>;
  createJourney(input: Record<string, unknown>): Promise<{ id: number; [key: string]: unknown }>;
  updateJourney(id: number, input: Record<string, unknown>): Promise<unknown>;
  deleteJourney(id: number): Promise<void>;
  replaceJourneySteps(
    journeyId: number,
    steps: Array<{ position: number; type: string; configJson: string }>,
  ): Promise<void>;
  saveJourneySecret(journeyId: number, envelopeJson: string, keyVersion?: number): Promise<void>;
  deleteJourneySecret(journeyId: number): Promise<void>;
  getJourney(id: number): Promise<{
    id: number;
    siteId: number;
    name: string;
    steps: Array<{ position: number; type: string; configJson: string }>;
  } | null>;
  getJourneySecret(id: number): Promise<{ envelopeJson: string } | null | undefined>;
  recordJourneyResult(input: JourneyRunResult): Promise<boolean>;
  createOperationalWarning(
    kind: string,
    message: string,
    siteId?: number | null,
    occurredAt?: string,
  ): Promise<void>;
}

type RouteContext = {
  Bindings: Env;
  Variables: { repository: JourneysRouteRepository };
};

interface Dependencies {
  runJourney?: (
    journey: ExecutableJourney,
    options: { checkedAt: Date; runKey: string; manual: true },
  ) => Promise<unknown>;
}

async function siteSandboxHosts(repository: JourneysRouteRepository, siteId: number): Promise<string[]> {
  const site = await repository.getSite(siteId);
  if (!site) throw new HTTPException(404, { message: "Site not found" });
  try {
    return JSON.parse(site.sandboxHostsJson ?? "[]") as string[];
  } catch {
    return [];
  }
}

async function sealJourneySecrets(env: Env, secrets: Record<string, string>): Promise<SecretEnvelope | null> {
  if (Object.keys(secrets).length === 0) return null;
  if (!encryptionConfigured(env)) {
    throw new Error("Set an ENCRYPTION_KEY of at least 32 characters before saving journey secrets");
  }
  return encryptSecretJson(secrets, await importEncryptionKey(env.ENCRYPTION_KEY!));
}

async function openJourneySecrets(env: Env, stored: { envelopeJson: string }): Promise<Record<string, string>> {
  const key = await importEncryptionKey(env.ENCRYPTION_KEY ?? "");
  return decryptSecretJson(JSON.parse(stored.envelopeJson) as SecretEnvelope, key);
}

/** Returns exactly the secrets the steps refer to, taking values that were not re-entered from storage. */
async function resolveSecrets(
  steps: JourneyStep[],
  entered: Record<string, string>,
  loadSaved: () => Promise<Record<string, string>>,
): Promise<Record<string, string>> {
  const keys = steps.flatMap((step) => (step.type === "fill" && step.secretKey ? [step.secretKey] : []));
  const saved = keys.some((key) => !entered[key]) ? await loadSaved() : {};
  return Object.fromEntries(
    keys.map((key) => {
      const value = entered[key] || saved[key];
      if (!value) throw new Error("Enter a value for every encrypted field");
      return [key, value];
    }),
  );
}

async function executableJourney(
  repository: JourneysRouteRepository,
  env: Env,
  journeyId: number,
): Promise<ExecutableJourney> {
  const journey = await repository.getJourney(journeyId);
  if (!journey) throw new HTTPException(404, { message: "Journey not found" });
  const sandboxHosts = await siteSandboxHosts(repository, journey.siteId);
  const stored = await repository.getJourneySecret(journeyId);
  let secrets: Record<string, string> = {};
  if (stored) {
    if (!env.ENCRYPTION_KEY) throw new Error("ENCRYPTION_KEY is required to run this journey");
    secrets = await openJourneySecrets(env, stored);
  }
  return {
    id: journey.id,
    siteId: journey.siteId,
    name: journey.name,
    sandboxHosts,
    steps: journey.steps.map((step) => JSON.parse(step.configJson) as JourneyStep),
    secrets,
  };
}

export function createJourneysRoutes(dependencies: Dependencies = {}) {
  const routes = new Hono<RouteContext>();

  routes.get("/", async (context) =>
    context.json({ journeys: await context.var.repository.listJourneys(parseId(context.req.param("siteId"))) }),
  );

  routes.post("/", async (context) => {
    try {
      const siteId = parseId(context.req.param("siteId"));
      const sandboxHosts = await siteSandboxHosts(context.var.repository, siteId);
      const input = validateJourneyInput(await context.req.json(), sandboxHosts);
      const envelope = await sealJourneySecrets(
        context.env,
        await resolveSecrets(input.steps, input.secrets, async () => ({})),
      );
      const now = new Date().toISOString();
      const journey = await context.var.repository.createJourney({
        siteId,
        name: input.name,
        createdAt: now,
        updatedAt: now,
      });
      await context.var.repository.replaceJourneySteps(
        journey.id,
        input.steps.map((step, position) => ({
          position,
          type: step.type,
          configJson: JSON.stringify(step),
        })),
      );
      if (envelope) {
        await context.var.repository.saveJourneySecret(journey.id, JSON.stringify(envelope), envelope.version);
      }
      return context.json({ journey, secretsConfigured: envelope !== null }, 201);
    } catch (error) {
      if (error instanceof HTTPException) throw error;
      return context.json({ error: error instanceof Error ? error.message : "Invalid journey" }, 400);
    }
  });

  routes.put("/:journeyId", async (context) => {
    try {
      const journeyId = parseId(context.req.param("journeyId"));
      const siteId = parseId(context.req.param("siteId"));
      const input = validateJourneyInput(
        await context.req.json(),
        await siteSandboxHosts(context.var.repository, siteId),
      );
      const { repository } = context.var;
      if ((await repository.getJourney(journeyId))?.siteId !== siteId) {
        return context.json({ error: "Journey not found" }, 404);
      }
      const secrets = await resolveSecrets(input.steps, input.secrets, async () => {
        const stored = await repository.getJourneySecret(journeyId);
        if (!stored) return {};
        try {
          return await openJourneySecrets(context.env, stored);
        } catch {
          throw new Error("The saved secrets cannot be decrypted. Enter every encrypted field again");
        }
      });
      const envelope = await sealJourneySecrets(context.env, secrets);
      // Secrets go first: steps must never refer to a value that is not stored yet.
      if (envelope) await repository.saveJourneySecret(journeyId, JSON.stringify(envelope), envelope.version);
      await repository.replaceJourneySteps(
        journeyId,
        input.steps.map((step, position) => ({
          position,
          type: step.type,
          configJson: JSON.stringify(step),
        })),
      );
      if (!envelope) await repository.deleteJourneySecret(journeyId);
      const journey = await repository.updateJourney(journeyId, { name: input.name });
      return context.json({ journey, secretsConfigured: envelope !== null });
    } catch (error) {
      if (error instanceof HTTPException) throw error;
      return context.json({ error: error instanceof Error ? error.message : "Invalid journey" }, 400);
    }
  });

  routes.post("/:journeyId/test", async (context) => {
    try {
      const journey = await executableJourney(
        context.var.repository,
        context.env,
        parseId(context.req.param("journeyId")),
      );
      const options = {
        checkedAt: new Date(),
        runKey: `manual-journey:${journey.id}:${crypto.randomUUID()}`,
        manual: true as const,
      };
      const runJourney =
        dependencies.runJourney ??
        ((target: ExecutableJourney, runOptions: typeof options) => {
          if (!context.env.BROWSER) throw new Error("Browser binding unavailable");
          return new JourneyRunner(context.var.repository, {
            openPage: () => openCloudflareJourneyPage(context.env.BROWSER as BrowserWorker, target.sandboxHosts),
          }).run(target, runOptions);
        });
      return context.json(await runJourney(journey, options));
    } catch (error) {
      if (error instanceof HTTPException) throw error;
      return context.json({ error: error instanceof Error ? error.message : "Unable to run journey" }, 400);
    }
  });

  routes.patch("/:journeyId/enabled", async (context) => {
    const journey = await context.var.repository.updateJourney(parseId(context.req.param("journeyId")), {
      enabled: await readEnabled(context.req),
    });
    return journey ? context.json(journey) : context.json({ error: "Journey not found" }, 404);
  });

  routes.delete("/:journeyId", async (context) => {
    await context.var.repository.deleteJourney(parseId(context.req.param("journeyId")));
    return context.body(null, 204);
  });

  return routes;
}


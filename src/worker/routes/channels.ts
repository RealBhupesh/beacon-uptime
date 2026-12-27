import { Hono } from "hono";
import { channelWarningKind, type D1Repository } from "../db/repository";
import { MISSING_TARGET, validateChannelInput, type ChannelTarget } from "../domain/alert-channels";
import { encryptionConfigured } from "../domain/config";
import { alertRulesSchema, parseInput, parseRules } from "../domain/settings";
import { encryptSecretJson, importEncryptionKey } from "../domain/crypto";
import { sendToChannel, testEvent } from "../services/alert-delivery";
import type { Env } from "../types";
import { SettingsStore } from "../db/settings-store";
import { parseId, readEnabled } from "./params";

type RouteContext = { Bindings: Env; Variables: { repository: D1Repository } };
type StoredChannel = NonNullable<Awaited<ReturnType<D1Repository["getAlertChannel"]>>>;

/** The stored address is never sent back to the browser, not even encrypted. */
function publicChannel({ id, kind, name, host, enabled, lastDeliveredAt, lastError, rulesJson }: StoredChannel) {
  return { id, kind, name, host, enabled, lastDeliveredAt, lastError, rules: parseRules(rulesJson) };
}

async function sealTarget(env: Env, target: ChannelTarget) {
  if (!encryptionConfigured(env)) {
    throw new Error("Set an ENCRYPTION_KEY of at least 32 characters before adding alert channels");
  }
  const envelope = await encryptSecretJson(target, await importEncryptionKey(env.ENCRYPTION_KEY!));
  return { envelopeJson: JSON.stringify(envelope), host: new URL(target.url).host };
}

export function createChannelsRoutes() {
  const routes = new Hono<RouteContext>();
  const invalid = (error: unknown) => ({ error: error instanceof Error ? error.message : "Invalid alert channel" });

  routes.get("/", async (context) =>
    context.json({
      channels: (await context.var.repository.listAlertChannels()).map(publicChannel),
      email: { rules: await new SettingsStore(context.env.DB).emailRules() },
    }),
  );

  routes.post("/", async (context) => {
    const body = await context.req.json();
    let input: ReturnType<typeof validateChannelInput>;
    let sealed: Awaited<ReturnType<typeof sealTarget>>;
    try {
      input = validateChannelInput(body);
      if (!input.target) throw new Error(MISSING_TARGET[input.kind]);
      sealed = await sealTarget(context.env, input.target);
    } catch (error) {
      return context.json(invalid(error), 400);
    }
    const channel = await context.var.repository.createAlertChannel({ kind: input.kind, name: input.name, ...sealed });
    return context.json(publicChannel(channel), 201);
  });

  routes.put("/:id", async (context) => {
    const id = parseId(context.req.param("id"));
    const body = await context.req.json();
    const current = await context.var.repository.getAlertChannel(id);
    if (!current) return context.json({ error: "Alert channel not found" }, 404);
    let changes: { name: string; envelopeJson?: string; host?: string; lastError?: null };
    try {
      const input = validateChannelInput({ ...body, kind: current.kind });
      changes = { name: input.name };
      if (input.target) changes = { ...changes, ...(await sealTarget(context.env, input.target)), lastError: null };
    } catch (error) {
      return context.json(invalid(error), 400);
    }
    const channel = await context.var.repository.updateAlertChannel(id, changes);
    return channel ? context.json(publicChannel(channel)) : context.json({ error: "Alert channel not found" }, 404);
  });

  routes.patch("/:id/enabled", async (context) => {
    const channel = await context.var.repository.updateAlertChannel(parseId(context.req.param("id")), {
      enabled: await readEnabled(context.req),
    });
    return channel ? context.json(publicChannel(channel)) : context.json({ error: "Alert channel not found" }, 404);
  });

  // Registered before "/:id" so the word is never read as an id.
  routes.put("/email/rules", async (context) => {
    const rules = parseInput(alertRulesSchema, await context.req.json());
    await new SettingsStore(context.env.DB).saveEmailRules(rules);
    return context.json({ rules });
  });

  routes.put("/:id/rules", async (context) => {
    const rules = parseInput(alertRulesSchema, await context.req.json());
    const channel = await context.var.repository.updateAlertChannel(parseId(context.req.param("id")), {
      rulesJson: JSON.stringify(rules),
    });
    return channel ? context.json(publicChannel(channel)) : context.json({ error: "Alert channel not found" }, 404);
  });

  routes.post("/:id/test", async (context) => {
    const { repository } = context.var;
    const channel = await repository.getAlertChannel(parseId(context.req.param("id")));
    if (!channel) return context.json({ error: "Alert channel not found" }, 404);
    const result = await sendToChannel(context.env, repository, channel, testEvent(), `test_${crypto.randomUUID()}`);
    if (!result.ok) return context.json({ error: `${channel.name} did not accept the message: ${result.error}` }, 502);
    await repository.resolveOperationalWarnings(channelWarningKind(channel.id), null, new Date().toISOString());
    return context.json({ delivered: true });
  });

  routes.delete("/:id", async (context) => {
    await context.var.repository.deleteAlertChannel(parseId(context.req.param("id")));
    return context.body(null, 204);
  });

  return routes;
}

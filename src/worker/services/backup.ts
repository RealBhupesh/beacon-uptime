import { z } from "zod";
import { MaintenanceStore } from "../db/maintenance-store";
import { D1Repository } from "../db/repository";
import { SettingsStore } from "../db/settings-store";
import { InsightStore } from "../db/insight-store";
import { targetInput, validateChannelInput, type AlertChannelKind, type ChannelTarget } from "../domain/alert-channels";
import { validateApiCheckInput, type ApiAuth } from "../domain/api-checks";
import { encryptionConfigured } from "../domain/config";
import { decryptSecretJson, encryptSecretJson, importEncryptionKey, type SecretEnvelope } from "../domain/crypto";
import { LimitError } from "../domain/errors";
import { createHeartbeatToken, validateHeartbeatInput } from "../domain/heartbeats";
import { validateJourneyInput, type JourneyInput } from "../domain/journeys";
import { maintenanceSchema } from "../domain/maintenance";
import { validateStoredPortCheck } from "../domain/port-checks";
import { parseRegions } from "../domain/regions";
import { alertRulesSchema, alertSettingsSchema, InputError, parseInput, parseRules, statusPageSchema, type AlertRules } from "../domain/settings";
import { validateSiteInput, type SiteInput } from "../domain/validation";
import type { Env } from "../types";

const FORMAT = "beacon-backup";
const VERSION = 1;

/** Everything confidential, keyed by position in the readable part of the file. */
interface BackupSecrets {
  checks: Record<string, { auth: ApiAuth; secretHeaders: Array<{ name: string; value: string }> }>;
  journeys: Record<string, Record<string, string>>;
  channels: Record<string, ChannelTarget>;
  heartbeats: Record<string, string>;
}

const passphraseSchema = z.string().min(12, "The passphrase needs at least 12 characters").max(1024);
export const exportSchema = z.object({ passphrase: passphraseSchema.optional() });

const items = z.array(z.record(z.string(), z.unknown())).max(200).default([]);
export const importSchema = z.object({
  passphrase: z.string().max(1024).optional(),
  backup: z.object(
    {
      format: z.literal(FORMAT, "This file is not a Beacon backup"),
      version: z.literal(VERSION, "This backup was made by a different version of Beacon"),
      sites: items,
      heartbeats: items,
      maintenance: items,
      channels: items,
      alertSettings: z.unknown().optional(),
      emailRules: z.unknown().optional(),
      statusPage: z.unknown().optional(),
      secrets: z
        .object({ salt: z.string().max(100), envelope: z.object({ version: z.number(), iv: z.string(), ciphertext: z.string() }) })
        .nullish(),
    },
    "This file is not a Beacon backup",
  ),
});

async function passphraseKey(passphrase: string, salt: Uint8Array): Promise<CryptoKey> {
  const material = await crypto.subtle.importKey("raw", new TextEncoder().encode(passphrase), "PBKDF2", false, ["deriveKey"]);
  return crypto.subtle.deriveKey(
    { name: "PBKDF2", hash: "SHA-256", salt: salt.slice().buffer, iterations: 100_000 },
    material,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

const parse = <T>(json: string) => JSON.parse(json) as T;
const message = (error: unknown) => (error instanceof Error ? error.message : "invalid");

export async function exportBackup(env: Env, passphrase?: string) {
  const repository = new D1Repository(env.DB);
  const settings = new SettingsStore(env.DB);
  const secrets: BackupSecrets = { checks: {}, journeys: {}, channels: {}, heartbeats: {} };
  const workspaceKey = passphrase && encryptionConfigured(env) ? await importEncryptionKey(env.ENCRYPTION_KEY!) : null;
  const unseal = async <T>(name: string, envelopeJson: string): Promise<T> => {
    try {
      if (!workspaceKey) throw new Error("no key");
      return await decryptSecretJson<T>(parse<SecretEnvelope>(envelopeJson), workspaceKey);
    } catch {
      throw new LimitError(`The credentials of "${name}" cannot be decrypted. Check ENCRYPTION_KEY, or export without credentials`);
    }
  };

  const details: Array<NonNullable<Awaited<ReturnType<D1Repository["getSiteDetail"]>>>> = [];
  const siteRows = await env.DB.prepare("SELECT id FROM sites ORDER BY id").all<{ id: number }>();
  for (const { id } of siteRows.results) {
    const detail = await repository.getSiteDetail(id);
    if (detail) details.push(detail);
  }
  const position = (siteId: number) => details.findIndex((detail) => detail.site.id === siteId);
  const positions = (ids: number[]) => ids.map(position).filter((index) => index >= 0);
  const portableRules = (rules: AlertRules) => ({ ...rules, siteIds: rules.siteIds && positions(rules.siteIds) });

  const sites = [];
  for (const [siteIndex, { site, checks, journeys }] of details.entries()) {
    const exportedChecks = [];
    for (const check of checks.filter((entry) => entry.kind !== "primary")) {
      if (check.credentialsConfigured && passphrase) {
        const stored = await repository.getHttpCheckSecret(check.id);
        if (stored) secrets.checks[`${siteIndex}.${exportedChecks.length}`] = await unseal(check.name, stored.envelopeJson);
      }
      exportedChecks.push({
        kind: check.kind,
        name: check.name,
        url: check.url,
        method: check.method,
        headers: parse(check.headersJson),
        body: check.body,
        bodyType: check.bodyType,
        assertions: parse(check.assertionsJson),
        enabled: check.enabled,
        hasCredentials: check.credentialsConfigured,
      });
    }
    const exportedJourneys = [];
    for (const journey of journeys) {
      if (journey.secretsConfigured && passphrase) {
        const stored = await repository.getJourneySecret(journey.id);
        if (stored) secrets.journeys[`${siteIndex}.${exportedJourneys.length}`] = await unseal(journey.name, stored.envelopeJson);
      }
      exportedJourneys.push({
        name: journey.name,
        steps: journey.steps.map((step) => parse(step.configJson)),
        enabled: journey.enabled,
      });
    }
    sites.push({
      name: site.name,
      primaryUrl: site.primaryUrl,
      enabled: site.enabled,
      certificateWarningDays: site.certificateWarningDays,
      sandboxHosts: parse(site.sandboxHostsJson),
      discoveryEnabled: site.discoveryEnabled,
      slowFactor: site.slowFactor,
      domainMonitoring: site.domainMonitoring,
      dnsAddresses: site.dnsAddresses,
      regions: parseRegions(site.regionsJson),
      labels: parse(site.labelsJson),
      checkIntervalMinutes: site.checkIntervalMinutes,
      uptimeTarget: site.uptimeTarget,
      statusVisible: site.statusVisible,
      checks: exportedChecks,
      journeys: exportedJourneys,
    });
  }

  const heartbeats = (await repository.listHeartbeats()).map((heartbeat, index) => {
    if (passphrase) secrets.heartbeats[index] = heartbeat.token;
    const { name, periodSeconds, graceSeconds, enabled } = heartbeat;
    return { name, periodSeconds, graceSeconds, enabled };
  });
  const channels = [];
  for (const [index, channel] of (await repository.listAlertChannels()).entries()) {
    if (passphrase) secrets.channels[index] = await unseal(channel.name, channel.envelopeJson);
    channels.push({ kind: channel.kind, name: channel.name, enabled: channel.enabled, rules: portableRules(parseRules(channel.rulesJson)) });
  }
  const { reminderMinutes, summary } = await settings.alerts();

  let sealed = null;
  if (passphrase) {
    const salt = crypto.getRandomValues(new Uint8Array(16));
    sealed = { salt: btoa(String.fromCharCode(...salt)), envelope: await encryptSecretJson(secrets, await passphraseKey(passphrase, salt)) };
  }
  return {
    format: FORMAT,
    version: VERSION,
    exportedAt: new Date().toISOString(),
    sites,
    heartbeats,
    maintenance: (await new MaintenanceStore(env.DB).list()).map(({ name, allSites, siteIds, startLocal, timeZone, durationMinutes, repeat, announce, enabled }) => ({
      name, allSites, siteIds: positions(siteIds), startLocal, timeZone, durationMinutes, repeat, announce, enabled,
    })),
    channels,
    alertSettings: { reminderMinutes, summary },
    emailRules: portableRules(await settings.emailRules()),
    statusPage: await settings.statusPage(),
    secrets: sealed,
  };
}

/**
 * Adds a backup to this workspace. Nothing that already exists is changed, every item goes through
 * the same validation as the forms, and whatever could not be taken over is reported by name.
 */
export async function importBackup(env: Env, input: z.output<typeof importSchema>) {
  const { backup } = input;
  let secrets: BackupSecrets = { checks: {}, journeys: {}, channels: {}, heartbeats: {} };
  if (backup.secrets && input.passphrase) {
    if (!encryptionConfigured(env)) throw new InputError("Set an ENCRYPTION_KEY of at least 32 characters before importing credentials");
    try {
      const salt = Uint8Array.from(atob(backup.secrets.salt), (character) => character.charCodeAt(0));
      secrets = await decryptSecretJson<BackupSecrets>(backup.secrets.envelope, await passphraseKey(input.passphrase, salt));
    } catch {
      throw new InputError("The passphrase does not match this backup");
    }
  }
  const repository = new D1Repository(env.DB);
  const settings = new SettingsStore(env.DB);
  const seal = async (value: unknown) => JSON.stringify(await encryptSecretJson(value, await importEncryptionKey(env.ENCRYPTION_KEY ?? "")));
  const created = { sites: 0, checks: 0, journeys: 0, heartbeats: 0, maintenance: 0, channels: 0 };
  const notes: string[] = [];
  const attempt = async (name: unknown, task: () => Promise<void>) => {
    try {
      await task();
    } catch (error) {
      const reason = error instanceof z.ZodError ? error.issues[0].message : message(error);
      notes.push(`"${String(name ?? "Unnamed")}" was not imported: ${reason}`);
    }
  };

  const existing = await env.DB.prepare("SELECT id, primary_url AS url FROM sites").all<{ id: number; url: string }>();
  /** Position in the file to id in this workspace. */
  const siteIds = new Map<number, number>();
  const published: number[] = [];
  const toIds = (value: unknown) =>
    (Array.isArray(value) ? value : []).map((index) => siteIds.get(Number(index))).filter((id): id is number => id !== undefined);

  for (const [siteIndex, raw] of backup.sites.entries()) {
    await attempt(raw.name, async () => {
      const site = validateSiteInput(raw as SiteInput);
      const known = existing.results.find((entry) => entry.url === site.primaryUrl);
      if (known) {
        siteIds.set(siteIndex, known.id);
        notes.push(`"${site.name}" was skipped because ${site.primaryUrl} is already monitored`);
        return;
      }
      const row = await repository.createSite(site);
      siteIds.set(siteIndex, row.id);
      created.sites += 1;
      if (raw.enabled === false) await repository.updateSite(row.id, { enabled: false });
      if (raw.statusVisible === true) published.push(row.id);

      for (const [index, entry] of (Array.isArray(raw.checks) ? raw.checks : []).entries()) {
        await attempt(entry?.name, async () => {
          if (entry.kind === "port") {
            await repository.createHttpCheck({
              ...validateStoredPortCheck(entry),
              siteId: row.id,
              kind: "port",
              enabled: entry.enabled !== false,
              createdAt: row.createdAt,
              updatedAt: row.createdAt,
            });
            created.checks += 1;
            return;
          }
          const credentials = secrets.checks[`${siteIndex}.${index}`];
          const check = validateApiCheckInput({ ...entry, ...credentials, sandboxConfirmed: true });
          const missing = entry.hasCredentials === true && !credentials;
          const envelope = credentials ? await seal({ auth: check.auth, secretHeaders: check.secretHeaders }) : null;
          const stored = await repository.createHttpCheck({
            siteId: row.id,
            kind: entry.kind === "discovered" ? "discovered" : "manual",
            name: check.name,
            url: check.url,
            method: check.method,
            headersJson: JSON.stringify(check.headers),
            body: check.body ?? null,
            bodyType: check.bodyType ?? null,
            assertionsJson: JSON.stringify(check.assertions),
            // Without its credentials the test could only fail and raise a false alarm.
            enabled: entry.enabled !== false && !missing,
            createdAt: row.createdAt,
            updatedAt: row.createdAt,
          });
          if (envelope) await repository.saveHttpCheckSecret(stored.id, envelope);
          if (missing) notes.push(`"${check.name}" is paused until you enter its credentials again`);
          created.checks += 1;
        });
      }
      for (const [index, entry] of (Array.isArray(raw.journeys) ? raw.journeys : []).entries()) {
        await attempt(entry?.name, async () => {
          const values = secrets.journeys[`${siteIndex}.${index}`] ?? {};
          const journey = validateJourneyInput({ ...(entry as JourneyInput), secrets: values }, site.sandboxHosts);
          const missing = journey.steps.some((step) => step.type === "fill" && step.secretKey && !values[step.secretKey]);
          const envelope = Object.keys(values).length > 0 ? await seal(values) : null;
          const stored = await repository.createJourney({
            siteId: row.id,
            name: journey.name,
            enabled: entry.enabled !== false && !missing,
            createdAt: row.createdAt,
            updatedAt: row.createdAt,
          });
          await repository.replaceJourneySteps(
            stored.id,
            journey.steps.map((step, position) => ({ position, type: step.type, configJson: JSON.stringify(step) })),
          );
          if (envelope) await repository.saveJourneySecret(stored.id, envelope);
          if (missing) notes.push(`"${journey.name}" is paused until you enter its secret values again`);
          created.journeys += 1;
        });
      }
    });
  }

  for (const [index, raw] of backup.heartbeats.entries()) {
    await attempt(raw.name, async () => {
      const heartbeat = validateHeartbeatInput(raw);
      const saved = secrets.heartbeats[index];
      const token = /^[0-9a-f]{48}$/.test(saved ?? "") ? saved : createHeartbeatToken();
      if (await env.DB.prepare("SELECT 1 FROM heartbeats WHERE token = ?1").bind(token).first()) {
        notes.push(`"${heartbeat.name}" was skipped because it already exists`);
        return;
      }
      const row = await repository.createHeartbeat({ ...heartbeat, token });
      if (raw.enabled === false) await repository.setHeartbeatEnabled(row.id, false);
      if (!saved) notes.push(`"${heartbeat.name}" has a new address. Update the job that uses it`);
      created.heartbeats += 1;
    });
  }

  const maintenance = new MaintenanceStore(env.DB);
  for (const raw of backup.maintenance) {
    await attempt(raw.name, async () => {
      const window = await maintenance.create(parseInput(maintenanceSchema, { ...raw, siteIds: toIds(raw.siteIds) }));
      if (raw.enabled === false) await maintenance.setEnabled(window.id, false);
      created.maintenance += 1;
    });
  }

  const localRules = (value: unknown) => {
    const rules = parseInput(alertRulesSchema.extend({ siteIds: z.array(z.number().int().min(0)).nullable().default(null) }), value ?? {});
    return { ...rules, siteIds: rules.siteIds && toIds(rules.siteIds) };
  };
  for (const [index, raw] of backup.channels.entries()) {
    await attempt(raw.name, async () => {
      const target = secrets.channels[index];
      if (!target) throw new Error("its address or key is not in the backup. Add it again on the Alerts page");
      const channel = validateChannelInput({ kind: raw.kind, name: raw.name, ...targetInput(raw.kind as AlertChannelKind, target) });
      const rulesJson = JSON.stringify(localRules(raw.rules));
      const row = await repository.createAlertChannel({
        kind: channel.kind,
        name: channel.name,
        host: new URL(channel.target!.url).host,
        envelopeJson: await seal(channel.target),
      });
      await repository.updateAlertChannel(row.id, { rulesJson, ...(raw.enabled === false ? { enabled: false } : {}) });
      created.channels += 1;
    });
  }

  // Settings only fill a gap; choices already made here win.
  const configured = new Set(
    (await env.DB.prepare("SELECT key FROM system_state").all<{ key: string }>()).results.map((row) => row.key),
  );
  if (backup.alertSettings && !configured.has("alert_settings")) {
    await attempt("Alert settings", async () => settings.saveAlerts(parseInput(alertSettingsSchema, backup.alertSettings)));
  }
  if (backup.emailRules && !configured.has("email_rules")) {
    await attempt("Email rules", async () => settings.saveEmailRules(localRules(backup.emailRules)));
  }
  if (backup.statusPage && !configured.has("status_page")) {
    await attempt("Status page", async () => {
      const page = parseInput(statusPageSchema, backup.statusPage);
      await new InsightStore(env.DB).setPublishedSites(published);
      // Restoring a backup must not publish anything by itself.
      await settings.saveStatusPage({ ...page, enabled: false });
      if (page.enabled) notes.push("The status page was imported but is not published. Turn it on when you are ready");
    });
  }
  return { created, notes };
}

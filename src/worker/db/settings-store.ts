import {
  alertSettingsSchema,
  parseRules,
  statusPageSchema,
  type AlertRules,
  type AlertSettings,
  type StatusPageSettings,
} from "../domain/settings";

/** Workspace settings, kept as JSON next to the scheduler state. */
export class SettingsStore {
  constructor(private readonly database: D1Database) {}

  private async read(key: string): Promise<string | null> {
    return this.database.prepare("SELECT value FROM system_state WHERE key = ?1").bind(key).first<string>("value");
  }

  private async write(key: string, value: unknown): Promise<void> {
    await this.database
      .prepare("INSERT INTO system_state (key, value) VALUES (?1, ?2) ON CONFLICT (key) DO UPDATE SET value = ?2")
      .bind(key, JSON.stringify(value))
      .run();
  }

  /** A random name for this Beacon, chosen on first use and never changed. */
  async workspaceId(): Promise<string> {
    const id = await this.database
      .prepare("INSERT INTO system_state (key, value) VALUES ('workspace_id', ?1) ON CONFLICT (key) DO UPDATE SET value = value RETURNING value")
      .bind(crypto.randomUUID())
      .first<string>("value");
    return id!;
  }

  async alerts(): Promise<AlertSettings & { updatedAt: string | null }> {
    const stored = JSON.parse((await this.read("alert_settings")) ?? "{}") as { updatedAt?: string };
    const parsed = alertSettingsSchema.safeParse(stored);
    return { ...(parsed.success ? parsed.data : alertSettingsSchema.parse({})), updatedAt: stored.updatedAt ?? null };
  }

  async saveAlerts(settings: AlertSettings): Promise<void> {
    await this.write("alert_settings", { ...settings, updatedAt: new Date().toISOString() });
  }

  async emailRules(): Promise<AlertRules> {
    return parseRules(await this.read("email_rules"));
  }

  async saveEmailRules(rules: AlertRules): Promise<void> {
    await this.write("email_rules", rules);
  }

  async statusPage(): Promise<StatusPageSettings> {
    const parsed = statusPageSchema.safeParse(JSON.parse((await this.read("status_page")) ?? "{}"));
    return parsed.success ? parsed.data : statusPageSchema.parse({});
  }

  async saveStatusPage(settings: StatusPageSettings): Promise<void> {
    await this.write("status_page", { ...settings, updatedAt: new Date().toISOString() });
  }

  async statusPageSavedAt(): Promise<string | null> {
    const stored = JSON.parse((await this.read("status_page")) ?? "{}") as { updatedAt?: string };
    return stored.updatedAt ?? null;
  }
}

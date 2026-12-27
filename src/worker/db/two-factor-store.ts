import { eq, isNotNull } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import type { Principal } from "../domain/access";
import { twoFactor } from "./schema";

const OWNER_SESSIONS = "owner_session_version";
const packHashes = (hashes: string[]) => hashes.map((hash) => `${hash} `).join("");

export type Account = "owner" | `user:${number}`;
export const accountOf = (userId: number | null | undefined): Account => (userId ? `user:${userId}` : "owner");
export const accountOfPrincipal = (principal: Principal): Account | null =>
  principal.kind === "key" ? null : accountOf(principal.id);

/** Second factors and session versions, for team members and for the owner alike. */
export class TwoFactorStore {
  private readonly db;

  constructor(private readonly database: D1Database) {
    this.db = drizzle(database);
  }

  get(account: Account) {
    return this.db.select().from(twoFactor).where(eq(twoFactor.account, account)).get();
  }

  async enabledAccounts(): Promise<Set<string>> {
    const rows = await this.db.select({ account: twoFactor.account }).from(twoFactor).where(isNotNull(twoFactor.enabledAt));
    return new Set(rows.map((row) => row.account));
  }

  /** Starts or restarts setup. false means it is already on, which this must never replace. */
  async startSetup(account: Account, userId: number | null, secretJson: string): Promise<boolean> {
    const result = await this.database
      .prepare(
        `INSERT INTO two_factor (account, user_id, secret_json, created_at) VALUES (?1, ?2, ?3, ?4)
         ON CONFLICT (account) DO UPDATE SET secret_json = ?3, created_at = ?4 WHERE enabled_at IS NULL`,
      )
      .bind(account, userId, secretJson, new Date().toISOString())
      .run();
    return result.meta.changes > 0;
  }

  /** Names the secret that was checked, in case setup was restarted in another tab meanwhile. */
  async enable(account: Account, secretJson: string, step: number, recoveryHashes: string[]): Promise<boolean> {
    const result = await this.database
      .prepare(
        `UPDATE two_factor SET enabled_at = ?3, last_step = ?4, recovery_hashes = ?5
         WHERE account = ?1 AND secret_json = ?2 AND enabled_at IS NULL`,
      )
      .bind(account, secretJson, new Date().toISOString(), step, packHashes(recoveryHashes))
      .run();
    return result.meta.changes > 0;
  }

  /** One statement decides, so of two simultaneous requests with the same code only one gets in. */
  async useStep(account: Account, secretJson: string, step: number): Promise<boolean> {
    const result = await this.database
      .prepare(
        `UPDATE two_factor SET last_step = ?3
         WHERE account = ?1 AND secret_json = ?2 AND enabled_at IS NOT NULL AND last_step < ?3`,
      )
      .bind(account, secretJson, step)
      .run();
    return result.meta.changes > 0;
  }

  async useRecoveryCode(account: Account, hash: string): Promise<boolean> {
    const result = await this.database
      .prepare(
        `UPDATE two_factor SET recovery_hashes = replace(recovery_hashes, ?2, '')
         WHERE account = ?1 AND enabled_at IS NOT NULL AND instr(recovery_hashes, ?2) > 0`,
      )
      .bind(account, `${hash} `)
      .run();
    return result.meta.changes > 0;
  }

  async replaceRecoveryCodes(account: Account, hashes: string[]): Promise<boolean> {
    const result = await this.database
      .prepare("UPDATE two_factor SET recovery_hashes = ?2 WHERE account = ?1 AND enabled_at IS NOT NULL")
      .bind(account, packHashes(hashes))
      .run();
    return result.meta.changes > 0;
  }

  async remove(account: Account): Promise<void> {
    await this.db.delete(twoFactor).where(eq(twoFactor.account, account));
  }

  /** Gives back an attempt that turned out right. Wrong ones keep counting even if the owner signs in between. */
  async refundAttempt(client: string): Promise<void> {
    await this.database.prepare("UPDATE login_attempts SET attempts = attempts - 1 WHERE client = ?1 AND attempts > 0").bind(client).run();
  }

  /** Owner sessions from before versions existed count as version 1. */
  async ownerSessionVersion(): Promise<number> {
    const value = await this.database.prepare("SELECT value FROM system_state WHERE key = ?1").bind(OWNER_SESSIONS).first<string>("value");
    return value === null ? 1 : Number(value);
  }

  /** Ends every session of an account and returns the version new ones must carry. */
  async revokeSessions(account: Account): Promise<number> {
    const statement =
      account === "owner"
        ? this.database
            .prepare(
              `INSERT INTO system_state (key, value) VALUES (?1, '2')
               ON CONFLICT (key) DO UPDATE SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT) RETURNING value AS version`,
            )
            .bind(OWNER_SESSIONS)
        : this.database
            .prepare("UPDATE users SET session_version = session_version + 1 WHERE id = ?1 RETURNING session_version AS version")
            .bind(Number(account.slice("user:".length)));
    return Number(await statement.first<string | number>("version"));
  }
}

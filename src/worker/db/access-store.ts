import { and, asc, desc, eq, isNull, lt, or, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { MAX_API_KEYS, MAX_USERS, type Role } from "../domain/access";
import { LimitError } from "../domain/errors";
import { apiKeys, auditLog, users } from "./schema";

const publicUser = {
  id: users.id,
  username: users.username,
  name: users.name,
  role: users.role,
  enabled: users.enabled,
  lastLoginAt: users.lastLoginAt,
  createdAt: users.createdAt,
};
const publicKey = {
  id: apiKeys.id,
  name: apiKeys.name,
  role: apiKeys.role,
  prefix: apiKeys.prefix,
  createdBy: apiKeys.createdBy,
  lastUsedAt: apiKeys.lastUsedAt,
  createdAt: apiKeys.createdAt,
};

/** Team members, API keys and the activity log. */
export class AccessStore {
  private readonly db;

  constructor(database: D1Database) {
    this.db = drizzle(database);
  }

  listUsers() {
    return this.db.select(publicUser).from(users).orderBy(asc(users.id));
  }

  getUser(id: number) {
    return this.db.select().from(users).where(eq(users.id, id)).get();
  }

  findUser(username: string) {
    return this.db.select().from(users).where(eq(users.username, username)).get();
  }

  async createUser(input: { username: string; name: string; role: Role; passwordHash: string }) {
    const existing = await this.db.select({ count: sql<number>`count(*)` }).from(users).get();
    if ((existing?.count ?? 0) >= MAX_USERS) throw new LimitError(`At most ${MAX_USERS} team members are supported`);
    const rows = await this.db
      .insert(users)
      .values({ ...input, createdAt: new Date().toISOString() })
      .onConflictDoNothing({ target: users.username })
      .returning(publicUser);
    if (!rows[0]) throw new LimitError("That username is already taken");
    return rows[0];
  }

  /** A new password or a disabled account ends every existing session of that user. */
  async updateUser(id: number, input: { name?: string; role?: Role; enabled?: boolean; passwordHash?: string }) {
    const endsSessions = input.passwordHash !== undefined || input.enabled === false;
    const rows = await this.db
      .update(users)
      .set({ ...input, ...(endsSessions ? { sessionVersion: sql`${users.sessionVersion} + 1` } : {}) })
      .where(eq(users.id, id))
      .returning();
    return rows[0];
  }

  async recordLogin(id: number) {
    await this.db.update(users).set({ lastLoginAt: new Date().toISOString() }).where(eq(users.id, id));
  }

  async deleteUser(id: number) {
    await this.db.delete(users).where(eq(users.id, id));
  }

  listKeys() {
    return this.db.select(publicKey).from(apiKeys).orderBy(asc(apiKeys.id));
  }

  async createKey(input: { name: string; role: Role; prefix: string; keyHash: string; createdBy: string }) {
    const existing = await this.db.select({ count: sql<number>`count(*)` }).from(apiKeys).get();
    if ((existing?.count ?? 0) >= MAX_API_KEYS) throw new LimitError(`At most ${MAX_API_KEYS} API keys are supported`);
    const rows = await this.db.insert(apiKeys).values({ ...input, createdAt: new Date().toISOString() }).returning(publicKey);
    return rows[0];
  }

  async useKey(keyHash: string) {
    const key = await this.db.select(publicKey).from(apiKeys).where(eq(apiKeys.keyHash, keyHash)).get();
    if (!key) return null;
    // Hourly precision is enough to spot unused keys and avoids a write on every request.
    const stale = new Date(Date.now() - 60 * 60_000).toISOString();
    if (!key.lastUsedAt || key.lastUsedAt < stale) {
      await this.db
        .update(apiKeys)
        .set({ lastUsedAt: new Date().toISOString() })
        .where(and(eq(apiKeys.id, key.id), or(isNull(apiKeys.lastUsedAt), lt(apiKeys.lastUsedAt, stale))));
    }
    return key;
  }

  async deleteKey(id: number) {
    await this.db.delete(apiKeys).where(eq(apiKeys.id, id));
  }

  async record(actor: string, action: string, target: string | null = null) {
    await this.db.insert(auditLog).values({ occurredAt: new Date().toISOString(), actor, action, target: target?.slice(0, 200) });
  }

  listActivity(before?: number, limit = 50) {
    return this.db
      .select()
      .from(auditLog)
      .where(before ? lt(auditLog.id, before) : undefined)
      .orderBy(desc(auditLog.id))
      .limit(limit);
  }
}

import { desc, eq, gt, isNull, or, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { MAX_ANNOUNCEMENTS, type Announcement, type AnnouncementInput } from "../domain/announcements";
import { LimitError } from "../domain/errors";
import { statusAnnouncements } from "./schema";

export class AnnouncementStore {
  private readonly db;

  constructor(database: D1Database) {
    this.db = drizzle(database);
  }

  /** Newest first. With `since`, leaves out those that ended before it. */
  async list(since?: string): Promise<Announcement[]> {
    return this.db
      .select()
      .from(statusAnnouncements)
      .where(since ? or(isNull(statusAnnouncements.endsAt), gt(statusAnnouncements.endsAt, since)) : undefined)
      .orderBy(desc(statusAnnouncements.id));
  }

  async get(id: number): Promise<Announcement | null> {
    return (await this.db.select().from(statusAnnouncements).where(eq(statusAnnouncements.id, id)).get()) ?? null;
  }

  async create(input: AnnouncementInput): Promise<Announcement> {
    const existing = await this.db.select({ count: sql<number>`count(*)` }).from(statusAnnouncements).get();
    if ((existing?.count ?? 0) >= MAX_ANNOUNCEMENTS) {
      throw new LimitError(`At most ${MAX_ANNOUNCEMENTS} announcements are supported. Delete old ones first`);
    }
    const now = new Date().toISOString();
    const rows = await this.db
      .insert(statusAnnouncements)
      .values({ ...input, uid: crypto.randomUUID(), createdAt: now, updatedAt: now })
      .returning();
    return rows[0];
  }

  async update(id: number, input: Partial<AnnouncementInput>, now = new Date()): Promise<Announcement | null> {
    const rows = await this.db
      .update(statusAnnouncements)
      .set({ ...input, updatedAt: now.toISOString() })
      .where(eq(statusAnnouncements.id, id))
      .returning();
    return rows[0] ?? null;
  }

  async delete(id: number): Promise<void> {
    await this.db.delete(statusAnnouncements).where(eq(statusAnnouncements.id, id));
  }
}

import { asc, eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { LimitError } from "../domain/errors";
import {
  maintenanceEnd,
  MAX_MAINTENANCE_WINDOWS,
  type MaintenanceInput,
  type MaintenanceWindow,
} from "../domain/maintenance";
import { maintenanceWindows, sites } from "./schema";

type Row = typeof maintenanceWindows.$inferSelect;
const fromRow = ({ siteIdsJson, ...row }: Row): MaintenanceWindow => ({ ...row, siteIds: JSON.parse(siteIdsJson) as number[] });

function toRow({ siteIds, ...input }: MaintenanceInput) {
  return { ...input, siteIdsJson: JSON.stringify(input.allSites ? [] : [...new Set(siteIds)]) };
}

export class MaintenanceStore {
  private readonly db;

  constructor(database: D1Database) {
    this.db = drizzle(database);
  }

  async list(): Promise<MaintenanceWindow[]> {
    return (await this.db.select().from(maintenanceWindows).orderBy(asc(maintenanceWindows.id))).map(fromRow);
  }

  /** Sites whose failures are expected right now. */
  async siteIdsAt(now: Date): Promise<Set<number>> {
    const windows = await this.list();
    if (windows.length === 0) return new Set();
    const rows = await this.db.select({ id: sites.id }).from(sites);
    return new Set(rows.map((row) => row.id).filter((id) => maintenanceEnd(windows, id, now)));
  }

  async create(input: MaintenanceInput): Promise<MaintenanceWindow> {
    const existing = await this.db.select({ count: sql<number>`count(*)` }).from(maintenanceWindows).get();
    if ((existing?.count ?? 0) >= MAX_MAINTENANCE_WINDOWS) {
      throw new LimitError(`At most ${MAX_MAINTENANCE_WINDOWS} maintenance windows are supported. Delete old ones first`);
    }
    const now = new Date().toISOString();
    const rows = await this.db.insert(maintenanceWindows).values({ ...toRow(input), createdAt: now, updatedAt: now }).returning();
    return fromRow(rows[0]);
  }

  async update(id: number, input: MaintenanceInput): Promise<MaintenanceWindow | null> {
    return this.set(id, toRow(input));
  }

  async setEnabled(id: number, enabled: boolean): Promise<MaintenanceWindow | null> {
    return this.set(id, { enabled });
  }

  private async set(id: number, values: Partial<Row>): Promise<MaintenanceWindow | null> {
    const rows = await this.db
      .update(maintenanceWindows)
      .set({ ...values, updatedAt: new Date().toISOString() })
      .where(eq(maintenanceWindows.id, id))
      .returning();
    return rows[0] ? fromRow(rows[0]) : null;
  }

  async delete(id: number): Promise<void> {
    await this.db.delete(maintenanceWindows).where(eq(maintenanceWindows.id, id));
  }
}

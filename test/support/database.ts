import { readdirSync, readFileSync } from "node:fs";
import { getPlatformProxy } from "wrangler";

export const migrationFiles = readdirSync("migrations").filter((name) => name.endsWith(".sql")).sort();

export async function applyMigration(database: D1Database, name: string): Promise<void> {
  const statements = readFileSync(`migrations/${name}`, "utf8")
    .replace(/^\s*--.*$/gm, "")
    .split(/;\s*(?:\n|$)/)
    .map((statement) => statement.trim())
    .filter(Boolean);
  await database.batch(statements.map((statement) => database.prepare(statement)));
}

/** A real D1 database (workerd + SQLite) with the production migrations applied. */
export async function createDatabase(migrations = migrationFiles) {
  const { env, dispose } = await getPlatformProxy<{ DB: D1Database }>({
    configPath: "test/support/wrangler.jsonc",
    persist: false,
  });
  for (const name of migrations) await applyMigration(env.DB, name);
  return { database: env.DB, dispose };
}

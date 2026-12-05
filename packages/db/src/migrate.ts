import { fileURLToPath } from "node:url";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { createDb, type Sql } from "./client";

export const MIGRATIONS_FOLDER = fileURLToPath(new URL("../drizzle", import.meta.url));

export async function runMigrations(sql: Sql, migrationsFolder = MIGRATIONS_FOLDER): Promise<void> {
  await migrate(createDb(sql), { migrationsFolder });
}

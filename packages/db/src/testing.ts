import { randomUUID } from "node:crypto";
import { createDb, createSql, type Sql } from "./client";
import { requireDatabaseUrl } from "./env";
import { runMigrations } from "./migrate";
import { seed } from "./seed";
import { appRoleUrl, setAppRolePassword } from "./tenant";

/**
 * Create a throwaway, empty database next to the one in DATABASE_URL, so tests
 * never touch dev data. Returns its client and a cleanup function. Test-only.
 */
export async function createTempDatabase(): Promise<{
  sql: Sql;
  url: string;
  drop: () => Promise<void>;
}> {
  const baseUrl = new URL(requireDatabaseUrl());
  const name = `parley_test_${randomUUID().replaceAll("-", "")}`;
  const admin = createSql(baseUrl.toString(), { max: 1 });
  await admin.unsafe(`create database "${name}"`);

  const tempUrl = new URL(baseUrl);
  tempUrl.pathname = `/${name}`;
  const sql = createSql(tempUrl.toString(), { max: 2 });

  return {
    sql,
    url: tempUrl.toString(),
    drop: async () => {
      await sql.end();
      await admin.unsafe(`drop database if exists "${name}" with (force)`);
      await admin.end();
    },
  };
}

let appPasswordSet: Promise<void> | undefined;

/**
 * The app role's URL for a migrated test database. Sets the role's password
 * once per process to POSTGRES_APP_PASSWORD (or the dev default), the same
 * value pnpm db:migrate sets. Test-only.
 */
export async function testAppUrl(url: string, ownerSql: Sql): Promise<string> {
  const password = process.env.POSTGRES_APP_PASSWORD || "parley_app_dev";
  appPasswordSet ??= setAppRolePassword(ownerSql, password);
  await appPasswordSet;
  return appRoleUrl(url, password);
}

/**
 * A migrated, seeded throwaway database with an owner client and an app-role
 * client (parley_app, row-level security applies). Test-only.
 */
export async function createAppTestDatabase(): Promise<{
  owner: Sql;
  app: Sql;
  url: string;
  appUrl: string;
  drop: () => Promise<void>;
}> {
  const temp = await createTempDatabase();
  await runMigrations(temp.sql);
  await seed(createDb(temp.sql));
  const appUrl = await testAppUrl(temp.url, temp.sql);
  const owner = createSql(temp.url, { max: 2 });
  const app = createSql(appUrl, { max: 2 });
  return {
    owner,
    app,
    url: temp.url,
    appUrl,
    drop: async () => {
      await app.end();
      await owner.end();
      await temp.drop();
    },
  };
}

import { randomUUID } from "node:crypto";
import { createSql, type Sql } from "./client";
import { requireDatabaseUrl } from "./env";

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

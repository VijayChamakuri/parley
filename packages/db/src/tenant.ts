import { sql as dsql } from "drizzle-orm";
import type postgres from "postgres";
import type { Db, Sql } from "./client";

// Tenant scoping for row-level security (ADR 0010, migration 0008).
//
// The app role (parley_app) sees and writes only rows of the tenant named by
// the transaction-local setting app.tenant_id. Every tenant-scoped query runs
// inside withTenant (drizzle) or withTenantSql (plain postgres.js), which open
// a transaction and set it first. Queries keep their own tenant_id filters as
// well; RLS is the backstop, not the only check.

/** The app role every runtime connection uses (DATABASE_URL_APP). */
export const APP_ROLE = "parley_app";

/**
 * Every table with row-level security, and the column its policy compares
 * with app.tenant_id. The isolation test fails if a table with a tenant_id
 * column is missing here, or if any table here lacks forced RLS.
 */
export const TENANT_TABLES = [
  { table: "tenants", column: "id" },
  { table: "calls", column: "tenant_id" },
  { table: "turns", column: "tenant_id" },
  { table: "bookings", column: "tenant_id" },
  { table: "sms_messages", column: "tenant_id" },
  { table: "recordings", column: "tenant_id" },
  { table: "users", column: "tenant_id" },
  { table: "sessions", column: "tenant_id" },
  { table: "audit_log", column: "tenant_id" },
  { table: "stripe_events", column: "tenant_id" },
] as const;

export type TenantTable = (typeof TENANT_TABLES)[number]["table"];

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isUuid(value: string): boolean {
  return UUID.test(value);
}

function checkTenantId(tenantId: string): void {
  // A malformed id would make every policy raise instead of matching nothing.
  if (!isUuid(tenantId)) throw new Error("withTenant needs a tenant UUID");
}

export type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

/** Run fn in a transaction scoped to one tenant (drizzle client). */
export async function withTenant<T>(
  db: Db,
  tenantId: string,
  fn: (tx: Tx) => Promise<T>,
): Promise<T> {
  checkTenantId(tenantId);
  return db.transaction(async (tx) => {
    await tx.execute(dsql`select set_config('app.tenant_id', ${tenantId}, true)`);
    return fn(tx);
  });
}

export type TenantSql = postgres.TransactionSql;

/** Run fn in a transaction scoped to one tenant (plain postgres.js client). */
export async function withTenantSql<T>(
  sql: Sql,
  tenantId: string,
  fn: (tx: TenantSql) => Promise<T>,
): Promise<T> {
  checkTenantId(tenantId);
  const result = await sql.begin(async (tx) => {
    await tx`select set_config('app.tenant_id', ${tenantId}, true)`;
    return fn(tx);
  });
  return result as T;
}

/** The same database as `url`, reached as the app role with `password`. */
export function appRoleUrl(url: string, password: string): string {
  const u = new URL(url);
  u.username = APP_ROLE;
  u.password = password;
  return u.toString();
}

/** SQL string literal, for the one utility statement that cannot take parameters. */
function literal(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

/**
 * Set the app role's login password. Roles are cluster-wide, so parallel test
 * runs can race on the same row; retry the "tuple concurrently updated" case.
 */
export async function setAppRolePassword(sql: Sql, password: string): Promise<void> {
  if (!password) throw new Error("POSTGRES_APP_PASSWORD must not be empty");
  for (let attempt = 0; ; attempt++) {
    try {
      await sql.unsafe(`alter role ${APP_ROLE} with password ${literal(password)}`);
      return;
    } catch (error) {
      if (attempt >= 4 || !/concurrently/.test((error as Error).message)) throw error;
      await new Promise((r) => setTimeout(r, 50 * (attempt + 1)));
    }
  }
}

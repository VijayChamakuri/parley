import { DEMO_BUSINESS_CONFIG, DEMO_TIME_ZONE } from "@parley/shared";
import { sql } from "drizzle-orm";
import { createUser, hashPassword } from "./auth";
import type { Db, Sql } from "./client";
import { DEMO_TENANT_ID, DEMO_TENANT_NAME } from "./constants";
import { tenants } from "./schema";
import { withTenantSql } from "./tenant";

export { DEMO_TENANT_ID, DEMO_TENANT_NAME };

/**
 * Create the demo tenant with its time zone, hours and services. Safe to run
 * any number of times: an existing business config is kept as it is.
 */
export async function seed(db: Db): Promise<void> {
  await db
    .insert(tenants)
    .values({
      id: DEMO_TENANT_ID,
      name: DEMO_TENANT_NAME,
      timezone: DEMO_TIME_ZONE,
      businessConfig: DEMO_BUSINESS_CONFIG,
    })
    .onConflictDoUpdate({
      target: tenants.id,
      set: { businessConfig: sql`coalesce(${tenants.businessConfig}, excluded.business_config)` },
    });
}

/** The demo owner's login, created only when DEMO_OWNER_PASSWORD is set. */
export const DEMO_OWNER_EMAIL = "owner@demo-barbershop.test";

/**
 * Create the demo tenant's owner, or reset its password. Owner-role
 * connection only. The password comes from DEMO_OWNER_PASSWORD; there is no
 * built-in default, so a fresh database has no dashboard login until one is
 * set or pnpm user:create runs.
 */
export async function seedDemoOwner(sql: Sql, password: string): Promise<void> {
  const updated = await withTenantSql(
    sql,
    DEMO_TENANT_ID,
    async (tx) =>
      tx`update users set password_hash = ${await hashPassword(password)}
       where email = ${DEMO_OWNER_EMAIL} and tenant_id = ${DEMO_TENANT_ID}`,
  );
  if (updated.count > 0) return;
  await createUser(sql, {
    tenantId: DEMO_TENANT_ID,
    email: DEMO_OWNER_EMAIL,
    password,
    role: "owner",
  });
}

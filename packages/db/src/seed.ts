import { DEMO_BUSINESS_CONFIG, DEMO_TIME_ZONE } from "@parley/shared";
import { sql } from "drizzle-orm";
import type { Db } from "./client";
import { tenants } from "./schema";

export const DEMO_TENANT_ID = "00000000-0000-4000-8000-000000000001";
export const DEMO_TENANT_NAME = "Demo Barbershop";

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

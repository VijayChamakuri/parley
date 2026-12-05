import type { Db } from "./client";
import { tenants } from "./schema";

export const DEMO_TENANT_ID = "00000000-0000-4000-8000-000000000001";
export const DEMO_TENANT_NAME = "Demo Barbershop";

/** Create the demo tenant. Safe to run any number of times. */
export async function seed(db: Db): Promise<void> {
  await db
    .insert(tenants)
    .values({ id: DEMO_TENANT_ID, name: DEMO_TENANT_NAME })
    .onConflictDoNothing({ target: tenants.id });
}

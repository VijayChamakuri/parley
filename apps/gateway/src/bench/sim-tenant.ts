import { createHash } from "node:crypto";
import { type Db, schema, withTenant } from "@parley/db";
import {
  DEMO_BUSINESS_CONFIG,
  DEMO_TIME_ZONE,
  localDate,
  nextWeekday,
  zonedToUtc,
} from "@parley/shared";

export function simulationTenantId(callSid: string): string {
  // A retried CallSid must prepare the same isolated demo tenant.
  const hash = createHash("sha256").update(`parley-sim:${callSid}`).digest("hex");
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-4${hash.slice(13, 16)}-8${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
}

export async function prepareSimulationTenant(
  db: Db,
  tenantId: string,
  slotTaken: boolean,
  now = new Date(),
): Promise<void> {
  // Inserting the tenant row itself is allowed under RLS because app.tenant_id
  // is set to the new tenant's id.
  await withTenant(db, tenantId, async (tx) => {
    const [tenant] = await tx
      .insert(schema.tenants)
      .values({
        id: tenantId,
        name: "Demo Barbershop",
        timezone: DEMO_TIME_ZONE,
        businessConfig: DEMO_BUSINESS_CONFIG,
      })
      .onConflictDoNothing()
      .returning({ id: schema.tenants.id });
    if (!tenant || !slotTaken) return;

    const day = nextWeekday(localDate(now, DEMO_TIME_ZONE), "tue");
    await tx.insert(schema.bookings).values({
      tenantId,
      customerName: "Fixture booking",
      customerPhone: "+13175550100",
      service: "haircut",
      startAt: zonedToUtc(day, "10:00", DEMO_TIME_ZONE),
      endAt: zonedToUtc(day, "10:30", DEMO_TIME_ZONE),
      idempotencyKey: "slot-taken-fixture",
    });
  });
}

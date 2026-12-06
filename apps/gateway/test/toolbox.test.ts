import { createDb, DEMO_TENANT_ID, runMigrations, type Sql, seed } from "@parley/db";
import { createTempDatabase } from "@parley/db/testing";
import { DEMO_BUSINESS_CONFIG, zonedToUtc } from "@parley/shared";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { prepareSimulationTenant, simulationTenantId } from "../src/bench/sim-tenant";
import { FakeSms } from "../src/providers/sms/fake";
import { type BookingStore, PgBookingStore } from "../src/tools/booking-store";
import { runTool, type ToolContext, toolDefinitions } from "../src/tools/toolbox";

const TZ = "America/Indiana/Indianapolis";
// Fixed clock: Friday 2026-12-11, 12:00 local. Saturday 2026-12-12 is open 9 to 18.
const NOW = zonedToUtc("2026-12-11", "12:00", TZ);

describe("toolbox against Postgres", () => {
  let sql: Sql;
  let drop: () => Promise<void>;
  let store: BookingStore;
  let otherTenant: string;
  let callId: string;
  let sms: FakeSms;

  beforeAll(async () => {
    ({ sql, drop } = await createTempDatabase());
    await runMigrations(sql);
    await seed(createDb(sql));
    store = new PgBookingStore(createDb(sql));
    const [t] = await sql<{ id: string }[]>`
      insert into tenants (name, business_config) values ('Other Shop', ${JSON.stringify(DEMO_BUSINESS_CONFIG)}::jsonb) returning id`;
    otherTenant = t?.id ?? "";
  });

  afterAll(async () => {
    await drop?.();
  });

  beforeEach(async () => {
    await sql`delete from sms_messages`;
    await sql`delete from bookings`;
    const [c] = await sql<{ id: string }[]>`
      insert into calls (tenant_id, channel) values (${DEMO_TENANT_ID}, 'browser') returning id`;
    callId = c?.id ?? "";
    sms = new FakeSms();
  });

  async function ctx(
    tenantId = DEMO_TENANT_ID,
    call: string | null = callId,
  ): Promise<ToolContext> {
    const tenant = await store.getTenant(tenantId);
    if (!tenant?.config) throw new Error("tenant has no config");
    return {
      tenant: { ...tenant, config: tenant.config },
      callId: call,
      bookings: store,
      sms,
      now: () => NOW,
    };
  }

  const book = async (c: ToolContext, overrides: Record<string, string> = {}) =>
    JSON.parse(
      (
        await runTool(c, "book_appointment", {
          service: "haircut",
          start: "2026-12-12T10:00",
          customer_name: "Sam Lee",
          customer_phone: "317 555 0100",
          ...overrides,
        })
      ).content,
    );

  it("names the next open date and its closest starts for a closed day (ADR 0009)", async () => {
    const c = await ctx();
    const check = async (input: Record<string, string>) =>
      JSON.parse(
        (await runTool(c, "check_availability", { service: "haircut", ...input })).content,
      );
    // Sunday 2026-12-13 and Monday 2026-12-14 are closed; Tuesday 2026-12-15 is open.
    const sunday = await check({ date: "2026-12-13", requested_start: "10:00" });
    expect(sunday).toMatchObject({
      ok: true,
      open: false,
      free_starts: [],
      requested_start_available: false,
      alternate_starts: [],
      next_open_date: "2026-12-15",
      next_open_day: "Tuesday, December 15",
    });
    // The twelve starts closest to 10 AM, in time order.
    expect(sunday.next_open_starts).toHaveLength(12);
    expect(sunday.next_open_starts[0]).toBe("09:00");
    expect(sunday.next_open_starts).toContain("10:00");
    expect(sunday.next_open_starts.at(-1)).toBe("11:45");

    const noTime = await check({ date: "2026-12-14" });
    expect(noTime.next_open_date).toBe("2026-12-15");
    expect(noTime.next_open_starts.slice(0, 2)).toEqual(["09:00", "09:15"]);

    // An open day carries no next-open fields.
    const open = await check({ date: "2026-12-12", requested_start: "10:00" });
    expect(open).not.toHaveProperty("next_open_date");
  });

  it("exposes three tools with JSON Schema inputs", () => {
    const defs = toolDefinitions();
    expect(defs.map((d) => d.name)).toEqual([
      "check_availability",
      "book_appointment",
      "send_sms_confirmation",
    ]);
    for (const d of defs) {
      expect(d.inputSchema.type).toBe("object");
      expect(d.inputSchema).not.toHaveProperty("$schema");
    }
  });

  it("books a slot, stores it in UTC, and the slot disappears from availability", async () => {
    const c = await ctx();
    const r = await book(c);
    expect(r).toMatchObject({
      ok: true,
      already_booked: false,
      service: "haircut",
      day: "Saturday, December 12",
      time: "10 AM",
      customer_phone: "+13175550100",
    });
    const [row] = await sql`select start_at, end_at, call_id, tenant_id from bookings`;
    expect(new Date(row?.start_at as string).toISOString()).toBe("2026-12-12T15:00:00.000Z");
    expect(new Date(row?.end_at as string).toISOString()).toBe("2026-12-12T15:30:00.000Z");
    expect(row?.call_id).toBe(callId);

    const avail = JSON.parse(
      (await runTool(c, "check_availability", { service: "haircut", date: "2026-12-12" })).content,
    );
    expect(avail.ok).toBe(true);
    expect(avail.free_starts).not.toContain("10:00");
    expect(avail.free_starts).not.toContain("09:45"); // would overlap 10:00 to 10:30
    expect(avail.free_starts).toContain("10:30");
  });

  it("reports the seeded Tuesday slot unavailable through the simulation tenant's toolbox", async () => {
    const tenantId = simulationTenantId("slot-fixture-test");
    const now = zonedToUtc("2026-12-05", "21:46", TZ);
    const database = createDb(sql);
    await prepareSimulationTenant(database, tenantId, true, now);
    await prepareSimulationTenant(database, tenantId, true, now);
    const [call] = await sql<{ id: string }[]>`
      insert into calls (tenant_id, channel) values (${tenantId}, 'sim') returning id`;
    const context = { ...(await ctx(tenantId, call?.id ?? null)), now: () => now };
    const check = async (requested_start: string) =>
      JSON.parse(
        (
          await runTool(context, "check_availability", {
            service: "haircut",
            date: "2026-12-08",
            requested_start,
          })
        ).content,
      );
    const taken = await check("10:00");
    expect(taken).toMatchObject({
      ok: true,
      date: "2026-12-08",
      requested_start: "10:00",
      requested_start_available: false,
    });
    expect(taken.free_starts).not.toContain("10:00");
    expect(taken.alternate_starts).toContain("10:30");
    expect(taken.alternate_starts).not.toContain("10:00");
    const later = await check("15:00");
    expect(later.free_starts).not.toContain("15:00");
    expect(later).toMatchObject({ requested_start_available: true, alternate_starts: [] });
  });

  it("returns the same booking for the same idempotency key", async () => {
    const c = await ctx();
    const first = await book(c);
    const again = await book(c);
    expect(again).toMatchObject({ ok: true, already_booked: true, booking_id: first.booking_id });
    const [{ n } = { n: 0 }] = await sql<{ n: number }[]>`select count(*)::int as n from bookings`;
    expect(n).toBe(1);
  });

  it("fails with slot_taken at the database constraint when another call holds the slot", async () => {
    await book(await ctx());
    const [c2] = await sql<{ id: string }[]>`
      insert into calls (tenant_id, channel) values (${DEMO_TENANT_ID}, 'browser') returning id`;
    // A different call: different idempotency key, so only the exclusion constraint stops it.
    const r = await book(await ctx(DEMO_TENANT_ID, c2?.id ?? null), { start: "2026-12-12T10:15" });
    expect(r).toEqual({ ok: false, reason: "slot_taken" });
  });

  it.each([
    ["outside hours (closing)", { start: "2026-12-12T17:45" }, "outside_hours"],
    ["outside hours (closed Monday)", { start: "2026-12-14T10:00" }, "outside_hours"],
    ["invalid phone", { customer_phone: "555 0100" }, "invalid_phone"],
    ["unknown service", { service: "perm" }, "unknown_service"],
    ["in the past", { start: "2026-12-11T11:00" }, "in_the_past"],
  ])("rejects %s", async (_label, overrides, reason) => {
    const r = await book(await ctx(), overrides);
    expect(r).toMatchObject({ ok: false, reason });
  });

  it("returns invalid input as an error result instead of throwing", async () => {
    const r = await runTool(await ctx(), "book_appointment", { service: "haircut" });
    expect(r.isError).toBe(true);
    expect(JSON.parse(r.content).error).toBe("invalid_input");
    expect((await runTool(await ctx(), "drop_tables", {})).isError).toBe(true);
  });

  it("keeps tenants apart: another tenant's booking neither blocks nor is visible", async () => {
    const mine = await book(await ctx());
    const other = await ctx(otherTenant, null);
    const avail = JSON.parse(
      (await runTool(other, "check_availability", { service: "haircut", date: "2026-12-12" }))
        .content,
    );
    expect(avail.free_starts).toContain("10:00");
    expect(await book(other)).toMatchObject({ ok: true }); // same time, other tenant
    const sms2 = JSON.parse(
      (await runTool(other, "send_sms_confirmation", { booking_id: mine.booking_id })).content,
    );
    expect(sms2).toEqual({ ok: false, reason: "booking_not_found" });
  });

  it("sends the SMS through the provider, records it, and does not send twice", async () => {
    const c = await ctx();
    const { booking_id } = await book(c);
    const r = JSON.parse((await runTool(c, "send_sms_confirmation", { booking_id })).content);
    expect(r).toEqual({ ok: true, status: "sent" });
    expect(sms.sent).toEqual([
      {
        to: "+13175550100",
        body: "Demo Barbershop: your haircut is booked for Saturday, December 12 at 10 AM. Call us if you need to change it.",
      },
    ]);
    const rows =
      await sql`select tenant_id, booking_id, to_phone, status, provider, provider_message_id from sms_messages`;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      booking_id,
      to_phone: "+13175550100",
      status: "sent",
      provider: "fake",
    });
    expect(rows[0]?.provider_message_id).toMatch(/^fake-/);

    const again = JSON.parse((await runTool(c, "send_sms_confirmation", { booking_id })).content);
    expect(again).toEqual({ ok: true, already_sent: true });
    expect(sms.sent).toHaveLength(1);
  });

  it("records a failed SMS attempt", async () => {
    const c = { ...(await ctx()), sms: new FakeSms({ fail: true }) };
    const { booking_id } = await book(c);
    const r = JSON.parse((await runTool(c, "send_sms_confirmation", { booking_id })).content);
    expect(r).toEqual({ ok: false, status: "failed" });
    const [row] = await sql`select status, error from sms_messages`;
    expect(row).toMatchObject({ status: "failed", error: "fake failure" });
  });
});

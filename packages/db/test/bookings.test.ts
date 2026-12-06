import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDb, DEMO_TENANT_ID, runMigrations, type Sql, seed } from "../src";
import { createTempDatabase } from "../src/testing";

describe("bookings constraints", () => {
  let sql: Sql;
  let drop: () => Promise<void>;
  let other: string;

  beforeAll(async () => {
    ({ sql, drop } = await createTempDatabase());
    await runMigrations(sql);
    await seed(createDb(sql));
    const [row] = await sql<
      { id: string }[]
    >`insert into tenants (name) values ('Other Shop') returning id`;
    other = row?.id ?? "";
  });

  afterAll(async () => {
    await drop?.();
  });

  const insert = (o: {
    tenant?: string;
    key: string;
    start: string;
    end: string;
    status?: "confirmed" | "cancelled";
    phone?: string;
  }) => sql`
    insert into bookings (tenant_id, customer_name, customer_phone, service, start_at, end_at, status, idempotency_key)
    values (${o.tenant ?? DEMO_TENANT_ID}, 'Sam', ${o.phone ?? "+13175550100"}, 'haircut',
            ${o.start}, ${o.end}, ${o.status ?? "confirmed"}, ${o.key})`;

  it("rejects an overlapping confirmed booking for the same tenant", async () => {
    await insert({ key: "a", start: "2026-12-12T15:00:00Z", end: "2026-12-12T15:30:00Z" });
    await expect(
      insert({ key: "b", start: "2026-12-12T15:15:00Z", end: "2026-12-12T15:45:00Z" }),
    ).rejects.toMatchObject({ code: "23P01", constraint_name: "bookings_no_overlap" });
  });

  it("allows back-to-back, cancelled-overlap and other-tenant bookings", async () => {
    await insert({ key: "c", start: "2026-12-12T15:30:00Z", end: "2026-12-12T16:00:00Z" });
    await insert({
      key: "d",
      status: "cancelled",
      start: "2026-12-12T15:00:00Z",
      end: "2026-12-12T15:30:00Z",
    });
    await insert({
      tenant: other,
      key: "a",
      start: "2026-12-12T15:00:00Z",
      end: "2026-12-12T15:30:00Z",
    });
  });

  it("rejects a reused idempotency key within a tenant", async () => {
    await expect(
      insert({ key: "a", start: "2026-12-13T15:00:00Z", end: "2026-12-13T15:30:00Z" }),
    ).rejects.toMatchObject({ code: "23505" });
  });

  it("requires an E.164 phone and end after start", async () => {
    await expect(
      insert({
        key: "e",
        phone: "317-555-0100",
        start: "2026-12-14T15:00:00Z",
        end: "2026-12-14T15:30:00Z",
      }),
    ).rejects.toMatchObject({ constraint_name: "bookings_phone_e164" });
    await expect(
      insert({ key: "f", start: "2026-12-14T15:30:00Z", end: "2026-12-14T15:00:00Z" }),
    ).rejects.toMatchObject({ constraint_name: "bookings_end_after_start" });
  });

  it("links a booking's call within the same tenant only", async () => {
    const [call] = await sql<{ id: string }[]>`
      insert into calls (tenant_id, channel) values (${other}, 'browser') returning id`;
    await expect(sql`
      insert into bookings (tenant_id, call_id, customer_name, customer_phone, service, start_at, end_at, idempotency_key)
      values (${DEMO_TENANT_ID}, ${call?.id ?? ""}, 'Sam', '+13175550100', 'haircut',
              '2026-12-20T15:00:00Z', '2026-12-20T15:30:00Z', 'g')`).rejects.toMatchObject({
      constraint_name: "bookings_call_id_tenant_id_calls_fk",
    });
  });
});

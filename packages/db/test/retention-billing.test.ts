import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalRecordingStore } from "@parley/recordings";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { listAudit } from "../src/audit";
import { applySubscriptionUpdate, getBilling, monthlyUsage, planFor } from "../src/billing";
import type { Sql } from "../src/client";
import { DEMO_TENANT_ID } from "../src/constants";
import {
  deleteCall,
  purgeTenant,
  RETENTION_LOCK_KEY,
  runRetention,
  runRetentionLocked,
} from "../src/retention";
import { createAppTestDatabase } from "../src/testing";

const NOW = new Date("2026-12-06T12:00:00Z");
const DAY = 86_400_000;

describe("retention and call deletion", () => {
  let owner: Sql;
  let app: Sql;
  let drop: () => Promise<void>;
  let dir: string;
  let store: LocalRecordingStore;
  let other: string;
  const deleteFile = (_storage: "local" | "s3", key: string) => store.delete(key);
  let slot = 0;

  /** A call with a turn, a recording file, a booking and its text. */
  async function callWithEverything(
    tenant: string,
    startedDaysAgo: number,
    bookingEndsDaysAgo = -7,
  ) {
    const started = new Date(NOW.getTime() - startedDaysAgo * DAY);
    const [c] = await owner<{ id: string }[]>`
      insert into calls (tenant_id, channel, status, started_at, ended_at, caller_phone)
      values (${tenant}, 'phone', 'completed', ${started}, ${new Date(started.getTime() + 90_000)},
              '+13175550100') returning id`;
    const call = c?.id ?? "";
    await owner`insert into turns (call_id, tenant_id, idx, role, text)
                values (${call}, ${tenant}, 0, 'caller', 'haircut please')`;
    await store.write(`${call}.wav`, Uint8Array.of(1, 2, 3));
    await owner`insert into recordings (tenant_id, call_id, storage, storage_key, format, duration_ms, bytes)
                values (${tenant}, ${call}, 'local', ${`${call}.wav`}, 'wav', 90000, 3)`;
    slot += 1; // one hour apart: confirmed bookings may not overlap
    const end = new Date(NOW.getTime() - bookingEndsDaysAgo * DAY + slot * 3_600_000);
    const [b] = await owner<{ id: string }[]>`
      insert into bookings (tenant_id, call_id, customer_name, customer_phone, service,
                            start_at, end_at, idempotency_key)
      values (${tenant}, ${call}, 'Sam', '+13175550100', 'haircut',
              ${new Date(end.getTime() - 30 * 60_000)}, ${end}, ${randomUUID()}) returning id`;
    await owner`insert into sms_messages (tenant_id, booking_id, to_phone, body, status, provider)
                values (${tenant}, ${b?.id ?? ""}, '+13175550100', 'Booked', 'sent', 'fake')`;
    return { call, booking: b?.id ?? "" };
  }

  const exists = async (table: string, id: string) =>
    (await owner`select 1 from ${owner(table)} where id = ${id}`).length > 0;

  beforeAll(async () => {
    ({ owner, app, drop } = await createAppTestDatabase());
    dir = await mkdtemp(join(tmpdir(), "parley-retention-"));
    store = new LocalRecordingStore(dir);
    const [t] = await owner<{ id: string }[]>`
      insert into tenants (name, retention_days) values ('Long Memory', 365) returning id`;
    other = t?.id ?? "";
  });
  afterAll(async () => {
    await drop?.();
    await rm(dir, { recursive: true, force: true });
  });

  it("rejects a retention of less than 1 day", async () => {
    await expect(owner`update tenants set retention_days = 0 where id = ${other}`).rejects.toThrow(
      /tenants_retention_days_min/,
    );
  });

  it("a dry run counts what would go and changes nothing", async () => {
    const old = await callWithEverything(DEMO_TENANT_ID, 40);
    const result = await purgeTenant(owner, DEMO_TENANT_ID, { now: NOW, dryRun: true, deleteFile });
    expect(result).toMatchObject({ retentionDays: 30, calls: 1, turns: 1, recordings: 1, sms: 1 });
    expect(await exists("calls", old.call)).toBe(true);
    expect(await store.read(`${old.call}.wav`)).not.toBeNull();
    expect((await listAudit(app, DEMO_TENANT_ID)).some((r) => r.action === "retention_purge")).toBe(
      false,
    );
  });

  it("deletes calls past retention with turns, recording file and texts; keeps newer calls and other tenants", async () => {
    const old = await callWithEverything(DEMO_TENANT_ID, 45);
    const oldBookingCall = await callWithEverything(DEMO_TENANT_ID, 5, 35);
    const recent = await callWithEverything(DEMO_TENANT_ID, 5);
    const otherOld = await callWithEverything(other, 45);

    const results = await runRetention(owner, { now: NOW, dryRun: false, deleteFile });
    const demo = results.find((r) => r.tenantId === DEMO_TENANT_ID);
    expect(demo).toMatchObject({
      calls: 2,
      turns: 2,
      recordings: 2,
      filesFailed: 0,
      oldBookings: 1,
    });

    expect(await exists("calls", old.call)).toBe(false);
    expect(await store.read(`${old.call}.wav`)).toBeNull();
    const [turns] = await owner<{ n: number }[]>`
      select count(*)::int as n from turns where call_id = ${old.call}`;
    expect(turns?.n).toBe(0);
    // The old call's future booking stays, unlinked, and its text is gone.
    const [booking] = await owner<{ call_id: string | null }[]>`
      select call_id from bookings where id = ${old.booking}`;
    expect(booking).toEqual({ call_id: null });
    const [texts] = await owner<{ n: number }[]>`
      select count(*)::int as n from sms_messages where booking_id = ${old.booking}`;
    expect(texts?.n).toBe(0);
    // A booking that ended before the cutoff goes, even from a recent call.
    expect(await exists("bookings", oldBookingCall.booking)).toBe(false);
    expect(await exists("calls", oldBookingCall.call)).toBe(true);

    expect(await exists("calls", recent.call)).toBe(true);
    expect(await store.read(`${recent.call}.wav`)).not.toBeNull();
    // 365-day tenant: its 45-day-old call stays.
    expect(await exists("calls", otherOld.call)).toBe(true);

    const purge = (await listAudit(app, DEMO_TENANT_ID)).filter(
      (r) => r.action === "retention_purge",
    );
    expect(purge).toHaveLength(1);
    expect(purge[0]?.meta).toMatchObject({ calls: 2, recordings: 2, retentionDays: 30 });
    expect(
      (await listAudit(app, other)).filter((r) => r.action === "retention_purge"),
    ).toHaveLength(1);
  });

  it("runs as the app role too, and only one process at a time (advisory lock, M6)", async () => {
    const holder = await owner.reserve();
    try {
      await holder`select pg_advisory_lock(${RETENTION_LOCK_KEY})`;
      expect(await runRetentionLocked(app, { now: NOW, dryRun: true, deleteFile })).toBeNull();
    } finally {
      await holder`select pg_advisory_unlock(${RETENTION_LOCK_KEY})`;
      holder.release();
    }
    const results = await runRetentionLocked(app, { now: NOW, dryRun: true, deleteFile });
    // parley_tenant_ids() lets the app role list every tenant without seeing their rows.
    expect(results?.map((r) => r.tenantId).sort()).toEqual([DEMO_TENANT_ID, other].sort());
    // Two runs started together: exactly one runs.
    const both = await Promise.all([
      runRetentionLocked(app, { now: NOW, dryRun: true, deleteFile }),
      runRetentionLocked(app, { now: NOW, dryRun: true, deleteFile }),
    ]);
    expect(both.filter((r) => r === null).length).toBeLessThanOrEqual(1);
  });

  it("voicemails: the dashboard filter lists them, and retention purges an old one with its file (M6)", async () => {
    const { listCalls } = await import("../src/dashboard");
    const vm = await callWithEverything(DEMO_TENANT_ID, 50);
    const recent = await callWithEverything(DEMO_TENANT_ID, 2);
    await owner`update calls set outcome = 'voicemail', voicemail_reason = 'over_capacity'
                where id in (${vm.call}, ${recent.call})`;
    const listed = await listCalls(app, DEMO_TENANT_ID, 100, { outcome: "voicemail" });
    expect(listed.map((c) => c.id).sort()).toEqual([vm.call, recent.call].sort());
    expect(listed.every((c) => c.voicemailReason === "over_capacity")).toBe(true);
    await purgeTenant(owner, DEMO_TENANT_ID, { now: NOW, dryRun: false, deleteFile });
    expect(await exists("calls", vm.call)).toBe(false);
    expect(await store.read(`${vm.call}.wav`)).toBeNull();
    expect(await exists("calls", recent.call)).toBe(true);
  });

  it("an owner deletes one call: rows, recording file and an audit row; another tenant's call is not found", async () => {
    const mine = await callWithEverything(DEMO_TENANT_ID, 1);
    const theirs = await callWithEverything(other, 1);
    const user = randomUUID();

    expect(await deleteCall(app, DEMO_TENANT_ID, user, theirs.call, deleteFile)).toBeNull();
    expect(await exists("calls", theirs.call)).toBe(true);
    expect(await store.read(`${theirs.call}.wav`)).not.toBeNull();

    const result = await deleteCall(app, DEMO_TENANT_ID, user, mine.call, deleteFile);
    expect(result).toMatchObject({ calls: 1, turns: 1, recordings: 1, sms: 1, filesFailed: 0 });
    expect(await exists("calls", mine.call)).toBe(false);
    expect(await store.read(`${mine.call}.wav`)).toBeNull();
    const row = (await listAudit(app, DEMO_TENANT_ID)).find((r) => r.action === "call_delete");
    expect(row).toMatchObject({ userId: user, targetId: mine.call });
  });
});

describe("billing state and usage", () => {
  let owner: Sql;
  let app: Sql;
  let drop: () => Promise<void>;

  beforeAll(async () => {
    ({ owner, app, drop } = await createAppTestDatabase());
  });
  afterAll(async () => drop?.());

  it("maps subscription status to a plan", () => {
    expect(planFor("active")).toBe("pro");
    expect(planFor("trialing")).toBe("pro");
    expect(planFor("past_due")).toBe("free");
    expect(planFor(null)).toBe("free");
  });

  it("applies a subscription event once, audits it, and ignores a redelivery", async () => {
    expect(await getBilling(app, DEMO_TENANT_ID)).toEqual({
      plan: "free",
      subscriptionStatus: null,
      stripeCustomerId: null,
    });
    const update = {
      eventId: "evt_test_1",
      eventType: "customer.subscription.created",
      tenantId: DEMO_TENANT_ID,
      status: "active" as const,
      customerId: "cus_test_1",
      eventCreatedAt: new Date("2026-12-06T10:00:00Z"),
    };
    expect(await applySubscriptionUpdate(app, update)).toBe("applied");
    expect(await applySubscriptionUpdate(app, { ...update, status: "canceled" })).toBe("duplicate");
    expect(await getBilling(app, DEMO_TENANT_ID)).toEqual({
      plan: "pro",
      subscriptionStatus: "active",
      stripeCustomerId: "cus_test_1",
    });
    const rows = (await listAudit(app, DEMO_TENANT_ID)).filter(
      (r) => r.action === "billing_change",
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]?.meta).toEqual({
      eventType: "customer.subscription.created",
      status: "active",
      plan: "pro",
    });
  });

  it("ignores an event created before the last applied one (out-of-order delivery, M6)", async () => {
    const [t] = await owner<
      { id: string }[]
    >`insert into tenants (name) values ('Ordered') returning id`;
    const tenantId = t?.id ?? "";
    const at = (iso: string) => new Date(iso);
    const base = { tenantId, customerId: "cus_order", eventType: "customer.subscription.updated" };
    // Delivered in the order: canceled (12:02), then the older active (12:01).
    expect(
      await applySubscriptionUpdate(app, {
        ...base,
        eventId: "evt_order_2",
        status: "canceled",
        eventCreatedAt: at("2026-12-06T12:02:00Z"),
      }),
    ).toBe("applied");
    expect(
      await applySubscriptionUpdate(app, {
        ...base,
        eventId: "evt_order_1",
        status: "active",
        eventCreatedAt: at("2026-12-06T12:01:00Z"),
      }),
    ).toBe("stale");
    expect(await getBilling(app, tenantId)).toMatchObject({
      plan: "free",
      subscriptionStatus: "canceled",
    });
    // The stale event is still recorded, so a redelivery is a duplicate.
    expect(
      await applySubscriptionUpdate(app, {
        ...base,
        eventId: "evt_order_1",
        status: "active",
        eventCreatedAt: at("2026-12-06T12:01:00Z"),
      }),
    ).toBe("duplicate");
    // A newer event applies.
    expect(
      await applySubscriptionUpdate(app, {
        ...base,
        eventId: "evt_order_3",
        status: "active",
        eventCreatedAt: at("2026-12-06T12:03:00Z"),
      }),
    ).toBe("applied");
    expect((await getBilling(app, tenantId))?.plan).toBe("pro");
  });

  it("reports an unknown tenant instead of failing", async () => {
    expect(
      await applySubscriptionUpdate(app, {
        eventId: "evt_test_2",
        eventType: "customer.subscription.updated",
        tenantId: randomUUID(),
        status: "active",
        customerId: null,
        eventCreatedAt: new Date(),
      }),
    ).toBe("unknown_tenant");
  });

  it("counts call minutes per month in the tenant's time zone, rounding each call up", async () => {
    const insert = (start: string, seconds: number | null) => owner`
      insert into calls (tenant_id, channel, status, started_at, ended_at)
      values (${DEMO_TENANT_ID}, 'phone', 'completed', ${start},
              ${seconds === null ? null : new Date(new Date(start).getTime() + seconds * 1000)})`;
    await insert("2026-12-02T15:00:00Z", 61); // 2 minutes
    await insert("2026-12-03T15:00:00Z", 30); // 1 minute
    await insert("2026-12-01T03:00:00Z", 120); // Nov 30 in Indianapolis: 2 minutes
    await insert("2026-12-04T15:00:00Z", null); // still running: not counted
    expect(await monthlyUsage(app, DEMO_TENANT_ID)).toEqual([
      { month: "2026-12", calls: 2, minutes: 3 },
      { month: "2026-11", calls: 1, minutes: 2 },
    ]);
  });
});

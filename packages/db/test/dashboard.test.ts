import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDb, createSql, DEMO_TENANT_ID, runMigrations, type Sql, seed } from "../src";
import { getCallDetail, getTenantInfo, listBookings, listCalls } from "../src/dashboard";
import { createTempDatabase } from "../src/testing";

describe("dashboard queries", () => {
  let sql: Sql;
  let drop: () => Promise<void>;
  let other: string;
  let bookedCall: string;
  let otherCall: string;

  beforeAll(async () => {
    const temp = await createTempDatabase();
    drop = temp.drop;
    await runMigrations(temp.sql);
    await seed(createDb(temp.sql));
    sql = createSql(temp.url, { max: 1 }); // plain client: Date objects

    const [t] = await sql<
      { id: string }[]
    >`insert into tenants (name) values ('Other Shop') returning id`;
    other = t?.id ?? "";

    const call = async (
      tenant: string,
      started: string,
      ended: string | null,
      outcome: string | null,
    ) => {
      const [c] = await sql<{ id: string }[]>`
        insert into calls (tenant_id, channel, status, started_at, ended_at, outcome)
        values (${tenant}, 'browser', ${ended ? "completed" : "in_progress"}, ${started}, ${ended}, ${outcome})
        returning id`;
      return c?.id ?? "";
    };
    bookedCall = await call(
      DEMO_TENANT_ID,
      "2026-12-05T15:00:00Z",
      "2026-12-05T15:02:30Z",
      "booked",
    );
    await call(DEMO_TENANT_ID, "2026-12-05T16:00:00Z", "2026-12-05T16:00:20Z", "abandoned");
    await call(DEMO_TENANT_ID, "2026-12-05T17:00:00Z", null, null);
    otherCall = await call(other, "2026-12-05T18:00:00Z", "2026-12-05T18:01:00Z", "no_booking");

    await sql`insert into turns (call_id, tenant_id, idx, role, text) values (${bookedCall}, ${DEMO_TENANT_ID}, 0, 'caller', 'haircut please')`;
    await sql`insert into turns (call_id, tenant_id, idx, role, text, end_reason, interrupted, barge_in_source,
                                 t_speech_end, t_asr_final, t_llm_first_token, t_tts_first_byte, t_playback_start,
                                 t_tool_start, t_tool_end, filler_spoken, t_barge_in_start, t_playback_stop)
              values (${bookedCall}, ${DEMO_TENANT_ID}, 1, 'agent', 'Let me check.', 'barge_in', true, 'partial',
                      '2026-12-05T15:00:10.000Z', '2026-12-05T15:00:10.300Z', '2026-12-05T15:00:10.500Z',
                      '2026-12-05T15:00:10.650Z', '2026-12-05T15:00:10.700Z',
                      '2026-12-05T15:00:10.520Z', '2026-12-05T15:00:10.600Z', true,
                      '2026-12-05T15:00:12.000Z', '2026-12-05T15:00:12.400Z')`;
    const [b] = await sql<{ id: string }[]>`
      insert into bookings (tenant_id, call_id, customer_name, customer_phone, service, start_at, end_at, idempotency_key)
      values (${DEMO_TENANT_ID}, ${bookedCall}, 'Sam Lee', '+13175550100', 'haircut',
              '2026-12-12T15:00:00Z', '2026-12-12T15:30:00Z', 'k1') returning id`;
    await sql`insert into sms_messages (tenant_id, booking_id, to_phone, body, status, provider, provider_message_id)
              values (${DEMO_TENANT_ID}, ${b?.id ?? ""}, '+13175550100', 'Booked', 'sent', 'fake', 'fake-1')`;
    await sql`
      insert into bookings (tenant_id, customer_name, customer_phone, service, start_at, end_at, idempotency_key)
      values (${DEMO_TENANT_ID}, 'Old Customer', '+13175550101', 'beard trim', '2026-11-01T15:00:00Z', '2026-11-01T15:15:00Z', 'k2'),
             (${DEMO_TENANT_ID}, 'Later Customer', '+13175550102', 'haircut', '2026-12-19T15:00:00Z', '2026-12-19T15:30:00Z', 'k3'),
             (${other}, 'Not Ours', '+13175550103', 'haircut', '2026-12-12T15:00:00Z', '2026-12-12T15:30:00Z', 'k4')`;
  });

  afterAll(async () => {
    await sql?.end();
    await drop?.();
  });

  it("reads the tenant's name and time zone", async () => {
    expect(await getTenantInfo(sql, DEMO_TENANT_ID)).toEqual({
      id: DEMO_TENANT_ID,
      name: "Demo Barbershop",
      timeZone: "America/Indiana/Indianapolis",
    });
  });

  it("lists only this tenant's calls, newest first, with duration, outcome and turn count", async () => {
    const calls = await listCalls(sql, DEMO_TENANT_ID);
    expect(calls.map((c) => [c.outcome, c.durationMs, c.turnCount, c.status])).toEqual([
      [null, null, 0, "in_progress"],
      ["abandoned", 20_000, 0, "completed"],
      ["booked", 150_000, 2, "completed"],
    ]);
    expect(calls[0]?.startedAt).toBeInstanceOf(Date);
    expect(calls.some((c) => c.id === otherCall)).toBe(false);
  });

  it("loads a call's transcript, timings, bookings and texts", async () => {
    const detail = await getCallDetail(sql, DEMO_TENANT_ID, bookedCall);
    expect(detail?.turns).toEqual([
      expect.objectContaining({ idx: 0, role: "caller", text: "haircut please", endReason: null }),
      expect.objectContaining({
        idx: 1,
        role: "agent",
        interrupted: true,
        endReason: "barge_in",
        bargeInSource: "partial",
        fillerSpoken: true,
        turnLatencyMs: 700,
        toolMs: 80,
        bargeInLatencyMs: 400,
      }),
    ]);
    expect(detail?.bookings.map((b) => [b.customerName, b.service])).toEqual([
      ["Sam Lee", "haircut"],
    ]);
    expect(detail?.sms.map((s) => [s.toPhone, s.status, s.provider])).toEqual([
      ["+13175550100", "sent", "fake"],
    ]);
  });

  it("hides other tenants' calls and rejects malformed ids", async () => {
    expect(await getCallDetail(sql, DEMO_TENANT_ID, otherCall)).toBeNull();
    expect(await getCallDetail(sql, other, bookedCall)).toBeNull();
    expect(await getCallDetail(sql, DEMO_TENANT_ID, "not-a-uuid")).toBeNull();
  });

  it("splits bookings into upcoming (soonest first) and past (latest first), tenant only", async () => {
    const { upcoming, past } = await listBookings(
      sql,
      DEMO_TENANT_ID,
      new Date("2026-12-06T00:00:00Z"),
    );
    expect(upcoming.map((b) => b.customerName)).toEqual(["Sam Lee", "Later Customer"]);
    expect(past.map((b) => b.customerName)).toEqual(["Old Customer"]);
    const theirs = await listBookings(sql, other, new Date("2026-12-06T00:00:00Z"));
    expect(theirs.upcoming.map((b) => b.customerName)).toEqual(["Not Ours"]);
  });
});

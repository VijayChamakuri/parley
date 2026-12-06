import { createDb, DEMO_TENANT_ID, runMigrations, type Sql, seed } from "@parley/db";
import { createAppTestDatabase, createTempDatabase } from "@parley/db/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PgBookingStore } from "../src/tools/booking-store";
import { PgTurnStore, type TurnRecord } from "../src/turn-store";

// The drizzle postgres-js driver makes this client return timestamps as strings.
const ms = (value: unknown) => new Date(value as string).getTime();

describe("PgTurnStore", () => {
  let sql: Sql;
  let drop: () => Promise<void>;
  let store: PgTurnStore;

  beforeAll(async () => {
    ({ sql, drop } = await createTempDatabase());
    await runMigrations(sql);
    await seed(createDb(sql));
    store = new PgTurnStore(createDb(sql));
  });

  afterAll(async () => {
    await drop?.();
  });

  it("stores a browser call with caller and agent turns at millisecond precision", async () => {
    const callId = await store.createCall({
      tenantId: DEMO_TENANT_ID,
      channel: "browser",
      providers: { mode: "fake", asr: "fake", llm: "fake", llmModel: "fake-llm", tts: "fake" },
    });
    const base = Date.UTC(2026, 11, 5, 12, 0, 0, 123);
    await store.saveTurn({
      callId,
      tenantId: DEMO_TENANT_ID,
      idx: 0,
      role: "caller",
      text: "hello",
      timings: null,
      interrupted: false,
      endReason: null,
      eotTrigger: "silence_timer",
      bargeInSource: null,
      tToolStart: null,
      tToolEnd: null,
      fillerSpoken: false,
      tBargeInStart: null,
      tPlaybackStop: null,
    });
    const latencyDetails = {
      t_end_of_turn: base + 199,
      t_llm_request: base + 202,
      t_llm_first_text: base + 303,
      t_tts_text_release: base + 403,
      tool_model_ms: 29,
      tool_execution_ms: 31,
    };
    await store.saveTurn({
      callId,
      tenantId: DEMO_TENANT_ID,
      idx: 1,
      latencyDetails,
      role: "agent",
      text: "hi there",
      timings: {
        t_speech_end: base,
        t_asr_final: base + 101,
        t_llm_first_token: base + 302,
        t_tts_first_byte: base + 503,
        t_playback_start: base + 604,
      },
      interrupted: true,
      endReason: "barge_in",
      eotTrigger: "silence_timer",
      bargeInSource: "partial",
      tToolStart: null,
      tToolEnd: null,
      fillerSpoken: false,
      tBargeInStart: base + 900,
      tPlaybackStop: base + 950,
    });
    await store.endCall(callId, DEMO_TENANT_ID, "completed");

    const [call] =
      await sql`select channel, status, providers, ended_at from calls where id = ${callId}`;
    expect(call).toMatchObject({
      channel: "browser",
      status: "completed",
      providers: { mode: "fake" },
    });
    expect(call?.ended_at).not.toBeNull();

    const turns = await sql`
      select idx, role, interrupted, end_reason, eot_trigger, barge_in_source, t_speech_end, t_playback_start, t_barge_in_start, t_playback_stop, latency_details
      from turns where call_id = ${callId} order by idx`;
    expect(
      turns.map((r) => [
        r.idx,
        r.role,
        r.interrupted,
        r.end_reason,
        r.eot_trigger,
        r.barge_in_source,
      ]),
    ).toEqual([
      [0, "caller", false, null, "silence_timer", null],
      [1, "agent", true, "barge_in", "silence_timer", "partial"],
    ]);
    expect(turns[0]?.latency_details).toBeNull();
    expect(turns[1]?.latency_details).toEqual(latencyDetails);
    expect(ms(turns[1]?.t_playback_start) - ms(turns[1]?.t_speech_end)).toBe(604);
    expect(ms(turns[1]?.t_playback_stop) - ms(turns[1]?.t_barge_in_start)).toBe(50);
  });
});

describe("Postgres stores as the app role (row-level security, ADR 0010)", () => {
  let db: Awaited<ReturnType<typeof createAppTestDatabase>>;
  let other: string;

  beforeAll(async () => {
    db = await createAppTestDatabase();
    const [t] = await db.owner<
      { id: string }[]
    >`insert into tenants (name) values ('Other') returning id`;
    other = t?.id ?? "";
  });
  afterAll(async () => db?.drop());

  const turn = (callId: string, text: string): TurnRecord => ({
    callId,
    tenantId: DEMO_TENANT_ID,
    idx: 0,
    role: "caller",
    text,
    timings: null,
    interrupted: false,
    endReason: null,
    eotTrigger: "speech_final",
    bargeInSource: null,
    tToolStart: null,
    tToolEnd: null,
    fillerSpoken: false,
    tBargeInStart: null,
    tPlaybackStop: null,
  });

  it("writes a call and its turns, masking card numbers and SSNs but keeping the phone", async () => {
    const store = new PgTurnStore(createDb(db.app));
    const callId = await store.createCall({
      tenantId: DEMO_TENANT_ID,
      channel: "browser",
      providers: { mode: "fake", asr: "fake", llm: "fake", llmModel: null, tts: "fake" },
    });
    await store.saveTurn(
      turn(callId, "I'm Sam at 317-555-0100, card 4111 1111 1111 1111, ssn 123-45-6789"),
    );
    await store.markDisclosed(callId, DEMO_TENANT_ID, new Date("2026-12-06T12:00:00Z"));
    await store.endCall(callId, DEMO_TENANT_ID, "completed");
    const [row] = await db.owner<
      { text: string }[]
    >`select text from turns where call_id = ${callId}`;
    expect(row?.text).toBe("I'm Sam at 317-555-0100, card [card], ssn [ssn]");
    const [call] = await db.owner<{ status: string; outcome: string; disclosed_at: Date }[]>`
      select status, outcome, disclosed_at from calls where id = ${callId}`;
    expect(call).toMatchObject({ status: "completed", outcome: "no_booking" });
    expect(call?.disclosed_at.toISOString()).toBe("2026-12-06T12:00:00.000Z");
  });

  it("cannot end or mark another tenant's call", async () => {
    const store = new PgTurnStore(createDb(db.app));
    const [c] = await db.owner<{ id: string }[]>`
      insert into calls (tenant_id, channel) values (${other}, 'phone') returning id`;
    await store.endCall(c?.id ?? "", DEMO_TENANT_ID, "failed");
    const [row] = await db.owner<
      { status: string }[]
    >`select status from calls where id = ${c?.id ?? ""}`;
    expect(row?.status).toBe("in_progress");
    await store.markDisclosed(c?.id ?? "", DEMO_TENANT_ID, new Date());
    const [still] = await db.owner<{ disclosed_at: Date | null }[]>`
      select disclosed_at from calls where id = ${c?.id ?? ""}`;
    expect(still?.disclosed_at).toBeNull();
  });

  it("books and records a text for its tenant, and sees no other tenant's data", async () => {
    const bookings = new PgBookingStore(createDb(db.app));
    expect((await bookings.getTenant(DEMO_TENANT_ID))?.disclosureText).toBe(
      "Hi, thanks for calling. This call may be recorded.",
    );
    const result = await bookings.createBooking({
      tenantId: DEMO_TENANT_ID,
      callId: null,
      customerName: "Sam",
      customerPhone: "+13175550100",
      service: "haircut",
      startAt: new Date("2030-01-08T15:00:00Z"),
      endAt: new Date("2030-01-08T15:30:00Z"),
      idempotencyKey: "app-role-1",
    });
    expect(result.kind).toBe("created");
    const id = result.kind === "created" ? result.booking.id : "";
    await bookings.recordSms({
      tenantId: DEMO_TENANT_ID,
      bookingId: id,
      toPhone: "+13175550100",
      body: "Booked",
      status: "sent",
      provider: "fake",
      providerMessageId: null,
      error: null,
    });
    expect(await bookings.smsSent(DEMO_TENANT_ID, id)).toBe(true);
    expect(await bookings.getBooking(other, id)).toBeNull();
    expect(await bookings.smsSent(other, id)).toBe(false);
    expect(
      await bookings.confirmedBetween(other, new Date("2030-01-01"), new Date("2030-02-01")),
    ).toEqual([]);
  });
});

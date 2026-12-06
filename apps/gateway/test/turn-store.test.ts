import { createDb, DEMO_TENANT_ID, runMigrations, type Sql, seed } from "@parley/db";
import { createTempDatabase } from "@parley/db/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PgTurnStore } from "../src/turn-store";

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
    await store.endCall(callId, "completed");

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

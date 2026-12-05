import { mkdtempSync, readFileSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";
import { createDb, createSql, DEMO_TENANT_ID, runMigrations, type Sql, seed } from "@parley/db";
import { createTempDatabase } from "@parley/db/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { collectM1Results, resultsFileName, writeM1Results } from "../src/measure/m1";
import { percentile, summarize } from "../src/measure/stats";
import { PgTurnStore } from "../src/turn-store";

describe("percentile (nearest rank)", () => {
  it.each([
    [[], 50, null],
    [[7], 50, 7],
    [[7], 95, 7],
    [[1, 2, 3, 4], 50, 2],
    [[4, 3, 2, 1], 95, 4],
    [Array.from({ length: 20 }, (_, i) => i + 1), 95, 19],
    [Array.from({ length: 100 }, (_, i) => i + 1), 50, 50],
  ])("percentile(%j, %d) = %j", (values, p, expected) => {
    expect(percentile(values, p)).toBe(expected);
  });

  it("summarizes", () => {
    expect(summarize([30, 10, 20])).toEqual({ n: 3, p50: 20, p95: 30, min: 10, max: 30 });
  });
});

it("names the results file in UTC", () => {
  expect(resultsFileName(new Date(Date.UTC(2026, 0, 2, 3, 4)))).toBe(
    "m1-browser-turns-20260102-0304.json",
  );
});

describe("collectM1Results", () => {
  let sql: Sql;
  let drop: () => Promise<void>;

  beforeAll(async () => {
    const temp = await createTempDatabase();
    drop = temp.drop;
    await runMigrations(temp.sql);
    await seed(createDb(temp.sql));
    const store = new PgTurnStore(createDb(temp.sql));
    const base = Date.UTC(2026, 11, 5, 12, 0, 0, 0);
    for (const [mode, latency, bargeIn] of [
      ["real", 700, null],
      ["real", 900, 120],
      ["fake", 100, null],
    ] as const) {
      const callId = await store.createCall({
        tenantId: DEMO_TENANT_ID,
        channel: "browser",
        providers: { mode, asr: "a", llm: "l", llmModel: "m", tts: "t" },
      });
      await store.saveTurn({
        callId,
        tenantId: DEMO_TENANT_ID,
        idx: 1,
        role: "agent",
        text: "hello",
        timings: {
          t_speech_end: base,
          t_asr_final: base + 100,
          t_llm_first_token: base + 300,
          t_tts_first_byte: base + latency - 50,
          t_playback_start: base + latency,
        },
        interrupted: bargeIn !== null,
        tBargeInStart: bargeIn === null ? null : base + 2000,
        tPlaybackStop: bargeIn === null ? null : base + 2000 + bargeIn,
      });
    }
    // Sim calls are never counted as browser data.
    const simCall = await store.createCall({
      tenantId: DEMO_TENANT_ID,
      channel: "sim",
      providers: { mode: "real", asr: "a", llm: "l", llmModel: "m", tts: "t" },
    });
    await store.saveTurn({
      callId: simCall,
      tenantId: DEMO_TENANT_ID,
      idx: 1,
      role: "agent",
      text: "x",
      timings: null,
      interrupted: false,
      tBargeInStart: null,
      tPlaybackStop: null,
    });
    // A plain client, like the CLI uses.
    sql = createSql(temp.url, { max: 1 });
  });

  afterAll(async () => {
    await sql?.end();
    await drop?.();
  });

  it("reports real-mode browser turns with exact latencies", async () => {
    const r = await collectM1Results(sql, { mode: "real", command: "pnpm measure:m1" });
    expect(r.channel).toBe("browser");
    expect(r.summary).toMatchObject({ calls: 2, agent_turns: 2, interrupted_turns: 1 });
    expect(r.summary.turn_latency_ms).toEqual({ n: 2, p50: 700, p95: 900, min: 700, max: 900 });
    expect(r.summary.barge_in_latency_ms).toMatchObject({ n: 1, p50: 120, p95: 120 });
    expect(r.turns[0]?.stages_ms).toEqual({ asrMs: 100, llmMs: 200, ttsMs: 350, transportMs: 50 });
    expect(r.providers).toEqual([{ mode: "real", asr: "a", llm: "l", llmModel: "m", tts: "t" }]);
    expect(r.command).toBe("pnpm measure:m1");
  });

  it("filters by provider mode", async () => {
    expect((await collectM1Results(sql, { mode: "fake", command: "x" })).summary.agent_turns).toBe(
      1,
    );
    expect((await collectM1Results(sql, { mode: "all", command: "x" })).summary.agent_turns).toBe(
      3,
    );
  });

  it("writes the results file", async () => {
    const r = await collectM1Results(sql, { mode: "real", command: "x" });
    const dir = mkdtempSync(join(os.tmpdir(), "parley-results-"));
    const path = writeM1Results(dir, r, new Date(Date.UTC(2026, 11, 5, 9, 7)));
    expect(path).toBe(join(dir, "m1-browser-turns-20261205-0907.json"));
    expect(JSON.parse(readFileSync(path, "utf8")).summary.agent_turns).toBe(2);
  });
});

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { MULAW_FRAME_BYTES, scenarioSchema } from "@parley/shared";
import { expect, it } from "vitest";
import { z } from "zod";
import { encodeMulaw } from "../src/audio/mulaw";
import { listScenarios, REPO_ROOT, readScenario } from "../src/bench/scenarios";
import { loadConfig } from "../src/config";
import { createProviders } from "../src/providers/router";

const database = { DATABASE_URL_APP: "postgres://fixture@localhost:5433/parley" };

it("validates all 20 shared scenarios and the exact JSON Schema mirror", () => {
  const scenarios = listScenarios();
  expect(scenarios).toHaveLength(20);
  expect(new Set(scenarios.map((s) => s.voice)).size).toBeGreaterThanOrEqual(3);
  const json = readFileSync(join(REPO_ROOT, "sim/scenarios/schema.json"), "utf8");
  expect(JSON.parse(json)).toEqual(z.toJSONSchema(scenarioSchema));
  const [fixture] = scenarios;
  expect(scenarioSchema.safeParse({ ...fixture, id: "../outside" }).success).toBe(false);
  expect(scenarioSchema.safeParse({ ...fixture, noise: { type: "traffic" } }).success).toBe(false);
  expect(
    scenarioSchema.safeParse({
      ...fixture,
      caller_turns: [{ text: "test", barge_in_after_ms: -1 }],
    }).success,
  ).toBe(false);
});

it("keeps natural pauses inside one scripted fake ASR turn", async () => {
  const scenario = readScenario("01-haircut-specific");
  const provider = createProviders(loadConfig(database), scenario);
  const heard: string[] = [];
  const completed: string[] = [];
  const asr = provider.asr.start(
    {
      onSpeechStarted: () => {},
      onPartial: () => {},
      onFinal: (event) => heard.push(event.text),
      onEndOfTurn: (event) => completed.push(event.trigger),
      onError: () => {},
    },
    "mulaw8k",
  );
  const speech = encodeMulaw(new Int16Array(MULAW_FRAME_BYTES).fill(4000));
  const silence = new Uint8Array(MULAW_FRAME_BYTES).fill(0xff);
  const feed = (samples: Uint8Array, frames: number) => {
    for (let frame = 0; frame < frames; frame++) asr.write(samples);
  };
  for (const [index, turn] of scenario.caller_turns.entries()) {
    feed(speech, 12);
    // 580 ms and 540 ms reproduce the contact clip's pauses. The corpus
    // also contains a 1.1 s mid-line gap.
    for (const pause of [29, 27, 55]) {
      feed(silence, pause);
      expect(heard).toHaveLength(index);
      expect(completed).toHaveLength(index);
      feed(speech, 12);
    }
    feed(silence, 70);
    expect(heard).toHaveLength(index + 1);
    expect(heard.at(-1)).toBe(turn.text);
    expect(completed).toHaveLength(index + 1);
    expect(completed.at(-1)).toBe("speech_final");
  }
  expect(heard).toEqual(scenario.caller_turns.map((turn) => turn.text));
  await asr.close();
});

it("selects only real providers when scenario data reaches the real provider router", () => {
  const config = loadConfig({
    ...database,
    PARLEY_PROVIDERS: "real",
    ANTHROPIC_API_KEY: "test-fixture",
    ANTHROPIC_MODEL: "test-fixture",
    DEEPGRAM_API_KEY: "test-fixture",
  });
  const providers = createProviders(config, readScenario("01-haircut-specific"));
  expect([providers.mode, providers.asr.name, providers.llm.name, providers.tts.name]).toEqual([
    "real",
    "deepgram",
    "anthropic",
    "deepgram-aura",
  ]);
});

it("selects Cartesia for real scenarios when TTS_PROVIDER=cartesia", () => {
  const config = loadConfig({
    ...database,
    PARLEY_PROVIDERS: "real",
    TTS_PROVIDER: "cartesia",
    ANTHROPIC_API_KEY: "test-fixture",
    ANTHROPIC_MODEL: "test-fixture",
    DEEPGRAM_API_KEY: "test-fixture",
    CARTESIA_API_KEY: "test-fixture",
    CARTESIA_VOICE_ID: "test-fixture",
  });
  const providers = createProviders(config, readScenario("01-haircut-specific"));
  expect(providers.tts.name).toBe("cartesia");
});

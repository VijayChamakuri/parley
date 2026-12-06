import { readFileSync } from "node:fs";
import { join } from "node:path";
import { MULAW_FRAME_BYTES, scenarioSchema } from "@parley/shared";
import { expect, it } from "vitest";
import { z } from "zod";
import { encodeMulaw } from "../src/audio/mulaw";
import { listScenarios, REPO_ROOT, readScenario } from "../src/bench/scenarios";
import { loadConfig } from "../src/config";
import { createProviders } from "../src/providers/router";

const database = { DATABASE_URL: "postgres://fixture@localhost:5433/parley" };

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

it("feeds the scenario's caller lines through the fake ASR in order", async () => {
  const scenario = readScenario("01-haircut-specific");
  const provider = createProviders(loadConfig(database), scenario);
  const heard: string[] = [];
  const asr = provider.asr.start(
    {
      onSpeechStarted: () => {},
      onPartial: () => {},
      onFinal: (event) => heard.push(event.text),
      onEndOfTurn: () => {},
      onError: () => {},
    },
    "mulaw8k",
  );
  const speech = encodeMulaw(new Int16Array(MULAW_FRAME_BYTES).fill(4000));
  const silence = new Uint8Array(MULAW_FRAME_BYTES).fill(0xff);
  for (const _turn of scenario.caller_turns) {
    for (let frame = 0; frame < 12; frame++) asr.write(speech);
    for (let frame = 0; frame < 50; frame++) asr.write(silence);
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
    CARTESIA_API_KEY: "test-fixture",
    CARTESIA_VOICE_ID: "test-fixture",
  });
  const providers = createProviders(config, readScenario("01-haircut-specific"));
  expect([providers.mode, providers.asr.name, providers.llm.name, providers.tts.name]).toEqual([
    "real",
    "deepgram",
    "anthropic",
    "cartesia",
  ]);
});

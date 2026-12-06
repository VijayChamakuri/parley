import type { AudioFormat } from "@parley/shared";
import { expect, it } from "vitest";
import { CallSession } from "../src/call-session";
import { createLogger } from "../src/logger";
import { FakeAsr, FakeLlm, FakeTts } from "../src/providers/fake";
import type { TtsEvents, TtsProvider } from "../src/providers/types";
import { MemoryTurnStore } from "../src/turn-store";
import { FakeTransport, makeRig, TENANT } from "./voice-helpers";

/** A fake voice that reports a model and records its warm-up format, like Aura does. */
function modelTts() {
  const fake = new FakeTts();
  const tts = {
    name: "deepgram-aura",
    model: "aura-2-thalia-en",
    warmedWith: null as AudioFormat | null,
    warmUp(format: AudioFormat) {
      tts.warmedWith = format;
    },
    start: (events: TtsEvents, format: AudioFormat) => fake.start(events, format),
    close: () => fake.close(),
  } satisfies TtsProvider & { warmedWith: AudioFormat | null };
  return tts;
}

it("records the TTS name and model on the call and warms up with the call's format", async () => {
  const store = new MemoryTurnStore();
  const tts = modelTts();
  const session = new CallSession({
    tenantId: TENANT,
    providers: { mode: "real", asr: new FakeAsr(), llm: new FakeLlm(), tts },
    store,
    transport: new FakeTransport(),
    log: createLogger("silent"),
  });
  await session.start();
  expect([...store.calls.values()][0]?.providers).toMatchObject({
    tts: "deepgram-aura",
    ttsModel: "aura-2-thalia-en",
  });
  expect(tts.warmedWith).toBe("pcm16k");
  await session.end();
});

it("records a null TTS model for fakes", async () => {
  const rig = await makeRig();
  expect([...rig.store.calls.values()][0]?.providers).toMatchObject({
    tts: "fake",
    ttsModel: null,
  });
  await rig.session.end();
});

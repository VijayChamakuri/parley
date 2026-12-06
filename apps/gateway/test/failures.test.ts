import { FAILURE_LINE } from "@parley/shared";
import { afterEach, describe, expect, it } from "vitest";
import { CallSession } from "../src/call-session";
import { createLogger } from "../src/logger";
import { FakeLlm } from "../src/providers/fake";
import type { LlmProvider } from "../src/providers/types";
import { MemoryTurnStore } from "../src/turn-store";
import { FlakyAsr, FlakyTts, HangingLlm } from "./flaky-providers";
import { FakeTransport, pause, silence, speak, TENANT, waitFor } from "./voice-helpers";

// Reconnect and failure handling (M6, ADR 0011), on the browser path with
// providers that drop or fail on cue. Phone-path fallbacks (voicemail) are
// covered in pilot-calls.test.ts.

let open: CallSession | undefined;
afterEach(async () => {
  await open?.end();
  open = undefined;
});

async function rig(opts: { asr?: FlakyAsr; tts?: FlakyTts; llm?: LlmProvider } = {}) {
  const transport = new FakeTransport();
  const store = new MemoryTurnStore();
  const asr = opts.asr ?? new FlakyAsr({ transcripts: ["I'd like a haircut on Saturday."] });
  const tts = opts.tts ?? new FlakyTts({ msPerChar: 5 });
  const llm = opts.llm ?? new FakeLlm({ reply: () => "Sure, let me look at Saturday." });
  const session = new CallSession({
    tenantId: TENANT,
    providers: { mode: "fake", asr, llm, tts },
    store,
    transport,
    log: createLogger("silent"),
    playbackTailMs: 0,
    reconnectBackoffMs: 10,
    llmTimeoutMs: 300,
  });
  await session.start();
  open = session;
  const callId = session.callId ?? "";
  return { session, transport, store, asr, tts, llm, callId };
}

const agentTexts = (store: MemoryTurnStore) =>
  store.turns.filter((t) => t.role === "agent").map((t) => t.text);

describe("ASR drops mid-call", () => {
  it("reconnects once and keeps the caller's in-flight words", async () => {
    const { session, transport, store, asr, callId } = await rig();
    speak(session, 200); // mid-utterance: no final yet
    asr.drop();
    speak(session, 200); // arrives while reconnecting: buffered for replay
    await waitFor(() => asr.starts === 2, { label: "reconnect" });
    silence(session, 600);
    await waitFor(() => transport.timings().length === 1, { label: "agent answered" });
    await session.idle();
    // The new stream heard the whole utterance again, from the replay buffer.
    expect(asr.written[1]).toBeGreaterThan(0);
    expect(store.turns.find((t) => t.role === "caller")?.text).toBe(
      "I'd like a haircut on Saturday.",
    );
    expect(agentTexts(store)).toEqual(["Sure, let me look at Saturday."]);
    expect(store.calls.get(callId)?.failures).toEqual(["asr"]);
  });

  it("falls back to the fallback line when the reconnect fails, instead of going silent", async () => {
    const asr = new FlakyAsr({ transcripts: ["Hello?"] });
    const { session, transport, store } = await rig({ asr });
    asr.failNextStarts = 1; // the reconnect itself fails
    asr.drop();
    await waitFor(() => transport.timings().length >= 1, { label: "fallback line" });
    await session.idle();
    expect(asr.starts).toBe(2);
    expect(agentTexts(store)).toEqual([FAILURE_LINE]);
    // The browser demo cannot listen without ASR, so the session ends.
    await waitFor(() => session.state === "ended", { label: "ended" });
  });
});

describe("ASR reconnect that throws (review fix)", () => {
  it("goes straight to the fallback line when start() throws on reconnect", async () => {
    const asr = new FlakyAsr({ transcripts: ["Hello?"] });
    const { session, transport, store, callId } = await rig({ asr });
    asr.throwNextStarts = 1;
    asr.drop();
    await waitFor(() => transport.timings().length >= 1, { label: "fallback line" });
    await session.idle();
    expect(asr.starts).toBe(2);
    expect(agentTexts(store)).toEqual([FAILURE_LINE]);
    expect(store.calls.get(callId)?.failures).toEqual(["asr", "asr"]);
    await waitFor(() => session.state === "ended", { label: "ended" });
  });
});

describe("TTS drops mid-call", () => {
  it("retries once when no audio had played, without repeating anything", async () => {
    const tts = new FlakyTts({ msPerChar: 5 });
    tts.failBeforeAudio = 1;
    const { session, transport, store, callId } = await rig({ tts });
    speak(session, 300);
    silence(session, 600);
    await waitFor(() => transport.timings().length === 1, { label: "reply" });
    await session.idle();
    expect(tts.starts).toBe(2);
    expect(transport.timings()[0]).toMatchObject({ endReason: "completed" });
    expect(agentTexts(store)).toEqual(["Sure, let me look at Saturday."]);
    expect(store.calls.get(callId)?.failures).toEqual(["tts"]);
  });

  it("does not repeat a half-spoken reply: it stops and keeps listening", async () => {
    const tts = new FlakyTts({ msPerChar: 20, chunkMs: 40 });
    tts.failAfterAudio = 1;
    const { session, transport, store } = await rig({ tts });
    speak(session, 300);
    silence(session, 600);
    await waitFor(() => transport.timings().length === 1, { label: "stopped reply" });
    await pause(100);
    expect(transport.timings()).toHaveLength(1);
    expect(transport.timings()[0]).toMatchObject({ endReason: "provider_error" });
    expect(tts.starts).toBe(1);
    expect(session.state).toBe("listening");
    await session.idle();
    expect(store.turns.filter((t) => t.role === "agent")).toHaveLength(1);
  });

  it("says the fallback line when the retry fails too", async () => {
    const tts = new FlakyTts({ msPerChar: 5 });
    tts.failBeforeAudio = 2;
    const { session, transport, store } = await rig({ tts });
    speak(session, 300);
    silence(session, 600);
    await waitFor(() => transport.timings().length === 2, { label: "fallback" });
    await session.idle();
    expect(transport.timings().map((t) => t.endReason)).toEqual(["provider_error", "completed"]);
    expect(agentTexts(store).at(-1)).toBe(FAILURE_LINE);
  });
});

describe("LLM errors and timeouts", () => {
  it("speaks the fallback line when the model does not answer within LLM_TIMEOUT_MS", async () => {
    const llm = new HangingLlm();
    const { session, transport, store, callId } = await rig({ llm });
    speak(session, 300);
    silence(session, 600);
    await waitFor(() => transport.timings().length === 2, { timeoutMs: 3000, label: "fallback" });
    await session.idle();
    expect(transport.timings()[0]).toMatchObject({ endReason: "provider_error" });
    expect(agentTexts(store).at(-1)).toBe(FAILURE_LINE);
    expect(store.calls.get(callId)?.failures).toEqual(["llm"]);
    expect(session.state).toBe("listening");
  });
});

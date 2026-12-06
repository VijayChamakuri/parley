import { afterEach, describe, expect, it } from "vitest";
import {
  callerTurn,
  frame,
  makeRig,
  pause,
  type Rig,
  silence,
  speak,
  waitFor,
} from "./voice-helpers";

// Barge-in needs confirmed caller words: at least BARGE_IN_MIN_WORDS (default
// 2) whose first word starts after agent playback began. The fake ASR emits
// one more word per 200 ms of speech, so 200 ms = 1 word, 400 ms = 2 words.

let rig: Rig | undefined;
afterEach(async () => {
  await rig?.session.end();
  rig = undefined;
});

/** A long agent reply, so it is still speaking while the test talks over it. */
const LONG_VOICE = { tts: { msPerChar: 55 } };

describe("barge-in needs confirmed words", () => {
  it("ignores SpeechStarted alone: the agent finishes, no playback.stop", async () => {
    rig = await makeRig({ session: { playbackTailMs: 300 } });
    const { session, transport, store } = rig;
    callerTurn(session);
    await waitFor(() => session.state === "speaking");
    speak(session, 40); // a breath or click: onset only, no words
    silence(session, 600);
    expect(session.state).toBe("speaking");
    await waitFor(() => transport.timings().length === 1, { label: "agent turn end" });
    expect(transport.timings()[0]).toMatchObject({
      endReason: "completed",
      interrupted: false,
      bargeInSource: null,
    });
    expect(transport.messages("playback.stop")).toHaveLength(0);
    await session.idle();
    expect(store.turns.filter((t) => t.role === "agent").map((t) => t.endReason)).toEqual([
      "completed",
    ]);
  });

  it("ignores a one-word partial while speaking", async () => {
    rig = await makeRig(LONG_VOICE);
    const { session, transport } = rig;
    callerTurn(session);
    await waitFor(() => session.state === "speaking");
    const before = transport.messages("transcript.partial").length;
    speak(session, 200);
    expect(transport.messages("transcript.partial").length).toBe(before + 1);
    expect(session.state).toBe("speaking");
    expect(transport.messages("playback.stop")).toHaveLength(0);
  });

  it("barges in on a two-word partial after playback start, from the SpeechStarted onset", async () => {
    let skew = 0;
    rig = await makeRig({ ...LONG_VOICE, session: { now: () => Date.now() + skew } });
    const { session, transport, store } = rig;
    callerTurn(session);
    await waitFor(() => session.state === "speaking");

    // Real-time-ish frames: 20 ms of clock per 20 ms frame.
    let onset = 0;
    for (let i = 0; i < 20 && session.state === "speaking"; i++) {
      skew += 20;
      if (i === 0) onset = Date.now() + skew;
      session.handleAudio(frame(4000));
    }
    expect(transport.messages("playback.stop")).toHaveLength(1);
    const msg = transport.timings()[0];
    expect(msg).toMatchObject({
      endReason: "barge_in",
      interrupted: true,
      bargeInSource: "partial",
    });

    await session.idle();
    const agent = store.turns.find((t) => t.role === "agent");
    expect(agent?.bargeInSource).toBe("partial");
    // t_barge_in_start is the first frame's arrival (the SpeechStarted onset),
    // not the later moment the second word was confirmed.
    expect(Math.abs((agent?.tBargeInStart ?? 0) - onset)).toBeLessThanOrEqual(5);
    expect(msg?.bargeInLatencyMs).toBeGreaterThanOrEqual(300);
  });

  it("does not barge in on words that started before playback; answers them afterwards", async () => {
    rig = await makeRig({ llm: { firstTokenDelayMs: 300 } });
    const { session, transport, store, llm } = rig;
    callerTurn(session); // "Hi, I'd like to book a haircut."
    await waitFor(() => session.state === "thinking");
    speak(session, 100); // the caller starts again while the agent is still thinking
    await waitFor(() => session.state === "speaking");
    speak(session, 400); // ...and keeps going: two-word partials, first word before playback
    silence(session, 600); // final + end of turn
    expect(transport.messages("playback.stop")).toHaveLength(0);

    await waitFor(() => transport.timings().length === 2, { label: "two answers" });
    expect(transport.timings().map((t) => [t.turnIdx, t.endReason])).toEqual([
      [1, "completed"],
      [3, "completed"],
    ]);
    expect(llm.requests[1]?.messages.at(-1)).toEqual({
      role: "user",
      content: "Tomorrow afternoon would be great.",
    });
    await session.idle();
    // Rows are written as turns end, so sort by idx.
    expect([...store.turns].sort((a, b) => a.idx - b.idx).map((t) => [t.idx, t.role])).toEqual([
      [0, "caller"],
      [1, "agent"],
      [2, "caller"],
      [3, "agent"],
    ]);
  });

  it.each([
    [100, true],
    [400, false],
  ])(
    "words starting %i ms before playback start interrupt: %s (ADR 0009 tolerance)",
    async (earlyMs, interrupts) => {
      rig = await makeRig(LONG_VOICE);
      const { session, transport } = rig;
      callerTurn(session);
      await waitFor(() => session.state === "speaking");
      // The first loud frames reached the gateway just before playback began.
      const before = Date.now() - earlyMs;
      for (let i = 0; i < 3; i++) session.handleAudio(frame(4000), before + i * 20);
      speak(session, 400);
      expect(transport.messages("playback.stop")).toHaveLength(interrupts ? 1 : 0);
    },
  );

  it("barges in at an end of turn whose combined words qualify (source end_of_turn)", async () => {
    rig = await makeRig({
      ...LONG_VOICE,
      asr: { transcripts: ["Hello there.", "Wait.", "Stop."], speechFinal: false },
    });
    const { session, transport } = rig;
    callerTurn(session); // "Hello there."
    silence(session, 300); // no speech_final: the silence timer ends this turn
    await waitFor(() => session.state === "speaking");

    speak(session, 200); // "Wait." (one word: partial and final do not qualify)
    silence(session, 300);
    speak(session, 200); // "Stop." cancels the silence timer
    silence(session, 300);
    expect(transport.messages("playback.stop")).toHaveLength(0);
    silence(session, 500); // timer fires: end of turn with "Wait. Stop."

    expect(transport.messages("playback.stop")).toHaveLength(1);
    expect(transport.timings()[0]).toMatchObject({
      endReason: "barge_in",
      bargeInSource: "end_of_turn",
      eotTrigger: "silence_timer",
    });
    expect(transport.messages("transcript.final").at(-1)?.text).toBe("Wait. Stop.");
  });

  it("barges in on a final when the partials were too short", async () => {
    rig = await makeRig({ ...LONG_VOICE, asr: { partialEveryMs: 1000 } });
    const { session, transport } = rig;
    callerTurn(session, 1000); // one partial per second
    await waitFor(() => session.state === "speaking");
    speak(session, 1000); // a one-word partial, then the full line as a final
    expect(transport.messages("playback.stop")).toHaveLength(0);
    silence(session, 300);
    expect(transport.timings()[0]).toMatchObject({ endReason: "barge_in", bargeInSource: "final" });
  });

  it("with bargeInMinWords = 1, one word is enough", async () => {
    rig = await makeRig({ ...LONG_VOICE, session: { bargeInMinWords: 1 } });
    const { session, transport } = rig;
    callerTurn(session);
    await waitFor(() => session.state === "speaking");
    speak(session, 200);
    expect(transport.timings()[0]).toMatchObject({
      endReason: "barge_in",
      bargeInSource: "partial",
    });
    await pause(10);
  });
});

describe("barge-in onset window", () => {
  /** Feed one 20 ms frame per 20 ms of (skewed) clock; returns the clock at the first frame. */
  function feedTimed(r: Rig, ms: number, amplitude: number, clock: { skew: number }) {
    let first = 0;
    for (let t = 0; t < ms; t += 20) {
      clock.skew += 20;
      if (t === 0) first = Date.now() + clock.skew;
      r.session.handleAudio(frame(amplitude));
    }
    return first;
  }

  it("ignores a SpeechStarted candidate older than the window", async () => {
    const clock = { skew: 0 };
    rig = await makeRig({
      ...LONG_VOICE,
      session: { now: () => Date.now() + clock.skew, bargeInOnsetWindowMs: 1500 },
    });
    const r = rig;
    callerTurn(r.session);
    await waitFor(() => r.session.state === "speaking");
    feedTimed(r, 40, 4000, clock); // a breath: candidate onset
    feedTimed(r, 400, 0, clock);
    clock.skew += 3000; // three seconds later the caller really talks
    const wordsAt = feedTimed(r, 400, 4000, clock);
    await r.session.idle();
    const agent = r.store.turns.find((t) => t.role === "agent");
    expect(agent?.endReason).toBe("barge_in");
    expect(Math.abs((agent?.tBargeInStart ?? 0) - wordsAt)).toBeLessThanOrEqual(5);
  });

  it("uses a SpeechStarted candidate inside the window", async () => {
    const clock = { skew: 0 };
    rig = await makeRig({
      ...LONG_VOICE,
      session: { now: () => Date.now() + clock.skew, bargeInOnsetWindowMs: 1500 },
    });
    const r = rig;
    callerTurn(r.session);
    await waitFor(() => r.session.state === "speaking");
    const breathAt = feedTimed(r, 40, 4000, clock); // onset
    feedTimed(r, 400, 0, clock); // 0.4 s later the words start
    feedTimed(r, 400, 4000, clock);
    await r.session.idle();
    const agent = r.store.turns.find((t) => t.role === "agent");
    expect(agent?.endReason).toBe("barge_in");
    expect(Math.abs((agent?.tBargeInStart ?? 0) - breathAt)).toBeLessThanOrEqual(5);
  });
});

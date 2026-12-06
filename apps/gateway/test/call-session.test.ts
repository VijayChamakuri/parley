import { FAILURE_LINE, TURN_TIMING_FIELDS } from "@parley/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FakeAsr, FakeLlm, FakeTts } from "../src/providers/fake";
import { callerTurn, makeRig, pause, type Rig, silence, speak, waitFor } from "./voice-helpers";

let rig: Rig | undefined;
afterEach(async () => {
  await rig?.session.end();
  rig = undefined;
});

describe("call session: normal turn", () => {
  it("runs listening -> thinking -> speaking -> listening with ordered timestamps", async () => {
    rig = await makeRig();
    const { session, transport, store } = rig;
    expect(transport.messages("session.ready")).toHaveLength(1);

    callerTurn(session);
    await waitFor(() => transport.timings().length === 1, { label: "turn.timings" });

    expect(transport.states()).toEqual(["listening", "thinking", "speaking", "listening"]);
    expect(transport.messages("transcript.final")[0]?.text).toBe("Hi, I'd like to book a haircut.");
    expect(transport.audioFrames()).toBeGreaterThan(0);

    const msg = transport.timings()[0];
    if (!msg) throw new Error("no timings");
    expect(msg.interrupted).toBe(false);
    expect(msg.endReason).toBe("completed");
    expect(msg.eotTrigger).toBe("speech_final");
    const t = msg.timings;
    for (const field of TURN_TIMING_FIELDS) expect(t[field], field).not.toBeNull();
    const ordered = TURN_TIMING_FIELDS.map((f) => t[f] as number);
    expect([...ordered].sort((a, b) => a - b)).toEqual(ordered);
    expect(msg.turnLatencyMs).toBe((t.t_playback_start as number) - (t.t_speech_end as number));
    const stages = Object.values(msg.stages) as number[];
    expect(stages.reduce((a, b) => a + b, 0)).toBe(msg.turnLatencyMs);
    expect(msg.bargeInLatencyMs).toBeNull();

    await session.idle();
    expect(store.turns.map((x) => [x.idx, x.role, x.interrupted])).toEqual([
      [0, "caller", false],
      [1, "agent", false],
    ]);
    expect(store.turns[1]?.timings).toEqual(t);
    const detail = store.turns[1]?.latencyDetails;
    expect(detail).toBeDefined();
    const milestones = [
      detail?.t_end_of_turn,
      detail?.t_llm_request,
      detail?.t_llm_first_text,
      detail?.t_tts_text_release,
      t.t_tts_first_byte,
    ] as number[];
    expect(milestones).toEqual(milestones.map(() => expect.any(Number)));
    expect([...milestones].sort((a, b) => a - b)).toEqual(milestones);
    expect(store.turns[1]?.text).toBe(
      "Thanks for calling Demo Barbershop. This is the test voice. How can I help you today?",
    );
  });

  it("warms speech synthesis before the first model request", async () => {
    const llm = new FakeLlm();
    const tts = Object.assign(new FakeTts({ msPerChar: 5 }), { warmUp: vi.fn() });
    rig = await makeRig({ session: { providers: { mode: "fake", asr: new FakeAsr(), llm, tts } } });
    expect(tts.warmUp).toHaveBeenCalledOnce();
    expect(llm.requests).toHaveLength(0);
    expect(tts.streams).toHaveLength(0);
    callerTurn(rig.session);
    await waitFor(() => rig?.transport.timings().length === 1);
    expect(llm.requests).toHaveLength(1);
    expect(tts.streams).toHaveLength(1);
    expect(tts.warmUp).toHaveBeenCalledOnce();
  });

  it("records a finished but empty provider reply as a provider error", async () => {
    rig = await makeRig({ llm: { reply: () => "   " } });
    const { session, transport, store } = rig;
    callerTurn(session);
    await waitFor(() => transport.timings().length === 1);
    await session.idle();
    expect(store.turns[1]).toMatchObject({ text: "", endReason: "provider_error" });
    expect(transport.messages("error")[0]).toMatchObject({ code: "provider_error" });
    expect(transport.audioFrames()).toBe(0);
  });

  it.each(["superseded", "call_ended"] as const)(
    "records why an agent turn ended before speaking: %s",
    async (reason) => {
      rig = await makeRig({ llm: { firstTokenDelayMs: 1000 } });
      const { session, store, llm } = rig;
      callerTurn(session);
      await waitFor(() => llm.requests.length === 1);
      if (reason === "superseded") callerTurn(session);
      else await session.end();
      await session.idle();
      expect(store.turns.find((turn) => turn.role === "agent")).toMatchObject({
        text: "",
        endReason: reason,
        timings: { t_playback_start: null },
      });
    },
  );

  it("starts TTS on the first complete sentence, before the LLM has finished", async () => {
    rig = await makeRig({ llm: { tokenDelayMs: 30 } });
    const { session, transport, tts, llm } = rig;
    callerTurn(session);
    await waitFor(() => tts.streams[0]?.pushed.length === 1, { label: "first sentence" });
    expect(tts.streams[0]?.pushed[0]).toBe("Thanks for calling Demo Barbershop.");
    // The LLM is still streaming the rest.
    expect(transport.timings()).toHaveLength(0);
    expect(llm.requests[0]?.signal.aborted).toBe(false);
  });

  it("releases trailing punctuation on idle while the model is still streaming", async () => {
    rig = await makeRig({ llm: { reply: () => "I can help.", tokenDelayMs: 200 } });
    const { session, transport, tts } = rig;
    callerTurn(session);
    await waitFor(() => transport.messages("agent.text").some((m) => m.delta === "help."));
    expect(tts.streams[0]?.pushed).toEqual([]);
    await waitFor(() => tts.streams[0]?.pushed.length === 1, { timeoutMs: 170 });
    expect(tts.streams[0]?.pushed).toEqual(["I can help."]);
    expect(transport.timings()).toHaveLength(0);
  });

  it("sends the caller and agent history to the LLM on the next turn", async () => {
    rig = await makeRig();
    const { session, transport, llm } = rig;
    callerTurn(session);
    await waitFor(() => transport.timings().length === 1);
    callerTurn(session);
    await waitFor(() => transport.timings().length === 2);
    expect(llm.requests[1]?.messages.map((m) => m.role)).toEqual(["user", "assistant", "user"]);
  });

  it("ignores silence", async () => {
    rig = await makeRig();
    silence(rig.session, 2000);
    await pause(50);
    expect(rig.transport.states()).toEqual(["listening"]);
  });
});

describe("call session: barge-in", () => {
  it("stops playback, aborts the LLM, cancels TTS and returns to listening", async () => {
    // Slow LLM so it is still streaming while the first sentence plays.
    rig = await makeRig({ llm: { tokenDelayMs: 40 } });
    const { session, transport, store, llm, tts } = rig;

    callerTurn(session);
    await waitFor(() => session.state === "speaking", { label: "speaking" });
    await waitFor(() => transport.audioFrames() > 2, { label: "agent audio" });

    speak(session, 400); // caller talks over the agent: a two-word partial
    const stopAt = transport.log.findIndex(
      (e) => e.kind === "json" && e.message.type === "playback.stop",
    );
    expect(stopAt).toBeGreaterThan(-1);
    expect(transport.messages("playback.stop")[0]).toMatchObject({
      turnIdx: 1,
      reason: "barge_in",
    });

    expect(llm.requests[0]?.signal.aborted).toBe(true);
    expect(tts.streams[0]?.cancelCalls).toBeGreaterThanOrEqual(1);
    expect(session.state).toBe("listening");
    expect(transport.states().slice(-3)).toEqual(["speaking", "interrupted", "listening"]);

    // Nothing else from the interrupted turn reaches the client.
    await pause(200);
    expect(transport.log.slice(stopAt + 1).filter((e) => e.kind === "audio")).toHaveLength(0);
    expect(session.outboundStats.queued).toBe(0);
    expect(
      transport.log
        .slice(stopAt + 1)
        .filter((e) => e.kind === "json" && e.message.type === "agent.text"),
    ).toHaveLength(0);

    const msg = transport.timings()[0];
    expect(msg?.interrupted).toBe(true);
    expect(msg?.endReason).toBe("barge_in");
    expect(msg?.bargeInLatencyMs).not.toBeNull();
    expect(msg?.bargeInLatencyMs).toBeGreaterThanOrEqual(0);

    await session.idle();
    const agent = store.turns.find((x) => x.role === "agent");
    expect(agent?.interrupted).toBe(true);
    expect(agent?.tBargeInStart).not.toBeNull();
    expect(agent?.tPlaybackStop).not.toBeNull();
    expect((agent?.tPlaybackStop ?? 0) - (agent?.tBargeInStart ?? 0)).toBe(msg?.bargeInLatencyMs);
  });

  it("measures barge-in from the frame where caller speech starts, even after an audio gap", async () => {
    let skew = 0;
    rig = await makeRig({
      llm: { tokenDelayMs: 40 },
      session: { now: () => Date.now() + skew },
    });
    const { session, transport } = rig;
    callerTurn(session);
    await waitFor(() => session.state === "speaking");
    // The client sent no audio for 5 s, then the caller talks over the agent.
    skew += 5000;
    speak(session, 400);
    const latency = transport.timings()[0]?.bargeInLatencyMs;
    expect(latency).not.toBeNull();
    expect(latency).toBeLessThan(100);
  });

  it("handles the caller's new utterance as the next turn", async () => {
    rig = await makeRig({ llm: { tokenDelayMs: 40 } });
    const { session, transport, store } = rig;
    callerTurn(session);
    await waitFor(() => session.state === "speaking");
    callerTurn(session); // barge in, then finish speaking
    await waitFor(() => transport.timings().length === 2, { label: "second turn" });
    await session.idle();
    expect(store.turns.map((x) => [x.idx, x.role, x.interrupted])).toEqual([
      [0, "caller", false],
      [1, "agent", true],
      [2, "caller", false],
      [3, "agent", false],
    ]);
  });

  it("stays interruptible while the client is still playing buffered audio", async () => {
    rig = await makeRig({ session: { playbackTailMs: 2000 } });
    const { session, transport, tts } = rig;
    callerTurn(session);
    await waitFor(() => tts.streams[0] !== undefined && session.outboundStats.sent > 0);
    // Everything is generated and sent quickly, but playback takes longer.
    await pause(400);
    expect(session.state).toBe("speaking");
    speak(session, 400);
    expect(transport.messages("playback.stop")).toHaveLength(1);
    expect(session.state).toBe("listening");
  });
});

describe("call session: backpressure", () => {
  it("keeps the outbound queue bounded when the socket is stalled", async () => {
    rig = await makeRig({
      tts: { msPerChar: 55, chunkIntervalMs: 1, firstChunkDelayMs: 1 },
      outbound: { maxQueuedFrames: 20, highWaterBytes: 1024, retryMs: 5 },
    });
    const { session, transport, tts } = rig;
    transport.buffered = 10_000_000; // client is not reading

    callerTurn(session);
    await waitFor(
      () => tts.streams[0]?.chunksEmitted !== undefined && tts.streams[0].chunksEmitted > 30,
      {
        label: "lots of TTS audio",
      },
    );
    await pause(100);
    const stats = session.outboundStats;
    expect(stats.sent).toBe(0);
    expect(stats.peak).toBeLessThanOrEqual(20);
    expect(stats.queued).toBeLessThanOrEqual(20);
    expect(stats.dropped).toBeGreaterThan(0);

    // When the client catches up, the queue drains.
    transport.buffered = 0;
    await waitFor(() => session.outboundStats.queued === 0, { label: "drain" });
    expect(session.outboundStats.sent).toBe(stats.queued);
  });

  it("sends slow TTS audio as it arrives without building a queue", async () => {
    rig = await makeRig({ tts: { msPerChar: 20, chunkMs: 100, chunkIntervalMs: 60 } });
    const { session, transport } = rig;
    callerTurn(session);
    await waitFor(() => transport.timings().length === 1, { timeoutMs: 10_000, label: "turn end" });
    // 100 ms chunks become 40 ms frames: at most three are ever waiting.
    expect(session.outboundStats.peak).toBeLessThanOrEqual(3);
    expect(session.outboundStats.dropped).toBe(0);
  }, 15_000);
});

describe("call session: speech while thinking", () => {
  it("does not abort the answer on SpeechStarted or partials, and the agent still speaks", async () => {
    rig = await makeRig({ llm: { firstTokenDelayMs: 400 } });
    const { session, transport, llm } = rig;
    callerTurn(session);
    await waitFor(() => session.state === "thinking");
    const partialsBefore = transport.messages("transcript.partial").length;
    speak(session, 300); // onset plus a partial, but no end of turn
    expect(transport.messages("transcript.partial").length).toBeGreaterThan(partialsBefore);
    expect(session.state).toBe("thinking");
    expect(llm.requests[0]?.signal.aborted).toBe(false);

    await waitFor(() => transport.timings().length === 1, { label: "answer" });
    expect(transport.audioFrames()).toBeGreaterThan(0);
    expect(transport.messages("playback.stop")).toHaveLength(0);
    expect(transport.timings()[0]).toMatchObject({ endReason: "completed", interrupted: false });
  });

  it("answers a second end of turn once, with the caller's combined words", async () => {
    rig = await makeRig({ llm: { firstTokenDelayMs: 400 } });
    const { session, transport, store, llm } = rig;
    callerTurn(session); // "Hi, I'd like to book a haircut."
    await waitFor(() => session.state === "thinking");
    callerTurn(session); // "Tomorrow afternoon would be great." before any agent audio

    await waitFor(
      () => transport.timings().filter((t) => t.endReason === "completed").length === 1,
      {
        label: "one completed answer",
      },
    );
    await pause(100);
    expect(llm.requests).toHaveLength(2);
    expect(llm.requests[0]?.signal.aborted).toBe(true);
    const messages = llm.requests[1]?.messages ?? [];
    expect(messages).toEqual([
      {
        role: "user",
        content: "Hi, I'd like to book a haircut. Tomorrow afternoon would be great.",
      },
    ]);
    expect(transport.timings().map((t) => [t.turnIdx, t.endReason, t.interrupted])).toEqual([
      [1, "superseded", false],
      [3, "completed", false],
    ]);
    expect(transport.messages("playback.stop")).toHaveLength(0);
    expect(transport.states()).toEqual([
      "listening",
      "thinking",
      "listening",
      "thinking",
      "speaking",
      "listening",
    ]);

    await session.idle();
    expect(store.turns.map((t) => [t.idx, t.role, t.text, t.endReason])).toEqual([
      [0, "caller", "Hi, I'd like to book a haircut.", null],
      [1, "agent", "", "superseded"],
      [2, "caller", "Tomorrow afternoon would be great.", null],
      [3, "agent", expect.stringContaining("Someone from the shop"), "completed"],
    ]);
  });
});

describe("call session: end_reason", () => {
  it("records completed, barge_in and superseded with interrupted only for barge_in", async () => {
    rig = await makeRig({ llm: { tokenDelayMs: 40, firstTokenDelayMs: 200 } });
    const { session, transport, store } = rig;
    // superseded: second utterance before any agent audio
    callerTurn(session);
    await waitFor(() => session.state === "thinking");
    callerTurn(session);
    // barge_in: speak over the agent once it is audible
    await waitFor(() => session.state === "speaking");
    speak(session, 400);
    // completed: the barge-in words end with silence and get a full answer
    silence(session, 600);
    await waitFor(() => transport.timings().some((t) => t.endReason === "completed"), {
      timeoutMs: 8000,
      label: "completed turn",
    });
    await session.idle();
    const agents = store.turns.filter((t) => t.role === "agent");
    expect(agents.map((t) => t.endReason)).toEqual(["superseded", "barge_in", "completed"]);
    for (const t of agents) expect(t.interrupted).toBe(t.endReason === "barge_in");
    expect(agents[1]?.tBargeInStart).not.toBeNull();
    expect(agents[0]?.tBargeInStart).toBeNull();
  }, 15_000);

  it("records provider_error when the LLM fails", async () => {
    rig = await makeRig({
      llm: {
        reply: () => {
          throw new Error("boom");
        },
      },
    });
    const { session, transport, store } = rig;
    callerTurn(session);
    await waitFor(() => transport.timings().length === 1);
    expect(transport.timings()[0]).toMatchObject({
      endReason: "provider_error",
      interrupted: false,
    });
    expect(transport.messages("error")[0]?.code).toBe("provider_error");
    // M6: instead of going silent, the agent says the fallback line, then listens.
    await waitFor(() => transport.timings().length === 2);
    expect(transport.timings()[1]).toMatchObject({ endReason: "completed" });
    expect(session.state).toBe("listening");
    await session.idle();
    const agent = store.turns.filter((t) => t.role === "agent");
    expect(agent[0]).toMatchObject({ endReason: "provider_error", interrupted: false });
    expect(agent[1]?.text).toBe(FAILURE_LINE);
  });
});

describe("call session: end", () => {
  it("records the in-flight turn as call_ended (not interrupted) and ends the call", async () => {
    rig = await makeRig({ llm: { tokenDelayMs: 40 } });
    const { session, transport, store } = rig;
    callerTurn(session);
    await waitFor(() => session.state === "speaking");
    await session.end("completed");
    expect(session.state).toBe("ended");
    expect(transport.states().at(-1)).toBe("ended");
    expect(transport.messages("playback.stop")).toHaveLength(0);
    expect(store.turns.find((t) => t.role === "agent")).toMatchObject({
      endReason: "call_ended",
      interrupted: false,
    });
    expect([...store.calls.values()][0]?.status).toBe("completed");
    rig = undefined;
  });
});

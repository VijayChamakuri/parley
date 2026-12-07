import { DEMO_TENANT_ID } from "@parley/db";
import { DEMO_BUSINESS_CONFIG, type ServerMessage } from "@parley/shared";
import { afterEach, describe, expect, it } from "vitest";
import { CallSession, type CallSessionOptions } from "../src/call-session";
import { createLogger } from "../src/logger";
import { percentile } from "../src/measure/stats";
import { TOOL_FILLER_LINE } from "../src/prompt";
import {
  FakeAsr,
  type FakeAsrOptions,
  FakeLlm,
  type FakeLlmOptions,
  FakeTts,
} from "../src/providers/fake";
import { FakeSms } from "../src/providers/sms/fake";
import type { LlmContentBlock, LlmMessage, LlmProvider } from "../src/providers/types";
import { demoTenant, MemoryBookingStore } from "../src/tools/booking-store";
import { MemoryTurnStore } from "../src/turn-store";
import { FakeTransport, pause, silence, speak, waitFor } from "./voice-helpers";

// Latency round 3 (ADR 0012) in the call session: speculative first round,
// early tool start, filler timing, and every flag off keeping the M6 behavior.

let open: CallSession | undefined;
afterEach(async () => {
  await open?.end();
  open = undefined;
});

const AVAILABILITY = {
  name: "check_availability",
  input: { service: "haircut", date: "2030-01-05" },
};

async function rig(
  o: {
    llm?: FakeLlmOptions;
    asr?: FakeAsrOptions;
    session?: Partial<CallSessionOptions>;
    wrapLlm?: (llm: FakeLlm) => LlmProvider;
    bookings?: MemoryBookingStore;
  } = {},
) {
  const transport = new FakeTransport();
  const store = new MemoryTurnStore();
  const llm = new FakeLlm({ firstTokenDelayMs: 20, tokenDelayMs: 1, ...o.llm });
  const bookings =
    o.bookings ?? new MemoryBookingStore([demoTenant(DEMO_TENANT_ID, DEMO_BUSINESS_CONFIG)]);
  const session = new CallSession({
    tenantId: DEMO_TENANT_ID,
    providers: {
      mode: "fake",
      // speech_final off: the end-of-turn silence timer (audio time) ends the turn,
      // so there is a window between the final and the end of turn.
      asr: new FakeAsr({ speechFinal: false, eotSilenceMs: 500, ...o.asr }),
      llm: o.wrapLlm?.(llm) ?? llm,
      tts: new FakeTts({ msPerChar: 3 }),
    },
    store,
    transport,
    log: createLogger("silent"),
    playbackTailMs: 0,
    tools: { bookings, sms: new FakeSms() },
    toolFillerMs: 0,
    ...o.session,
  });
  await session.start();
  open = session;
  return { session, transport, store, llm };
}

const toolCalls = (t: FakeTransport) =>
  t.messages("tool.call").map((m: Extract<ServerMessage, { type: "tool.call" }>) => m.name);

const agentTurns = (store: MemoryTurnStore) => store.turns.filter((t) => t.role === "agent");

/** Every tool_use in history is followed by its tool_result in the next user message. */
function expectPaired(messages: LlmMessage[]) {
  messages.forEach((m, i) => {
    if (m.role !== "assistant" || !Array.isArray(m.content)) return;
    const uses = m.content.filter((b) => b.type === "tool_use") as Extract<
      LlmContentBlock,
      { type: "tool_use" }
    >[];
    if (uses.length === 0) return;
    const next = messages[i + 1];
    expect(next?.role).toBe("user");
    const results = Array.isArray(next?.content)
      ? next.content.flatMap((b) => (b.type === "tool_result" ? [b.toolUseId] : []))
      : [];
    for (const u of uses) expect(results).toContain(u.id);
  });
}

describe("speculative model request (SPECULATIVE_LLM)", () => {
  it("starts at the final, releases nothing until the end of turn, then serves the turn", async () => {
    const { session, transport, store, llm } = await rig({
      llm: { reply: () => "Sure, I can help with that." },
      session: { speculativeLlm: true },
    });
    speak(session, 400);
    silence(session, 400); // the final segment arrives; the 500 ms timer runs
    await waitFor(() => llm.requests.length === 1, { label: "speculative request" });
    await pause(80); // its reply has streamed in, buffered
    expect(transport.messages("agent.text")).toEqual([]);
    expect(transport.audioFrames()).toBe(0);
    silence(session, 600); // end of turn
    await waitFor(() => transport.timings().length === 1, { label: "reply" });
    await session.idle();
    expect(llm.requests).toHaveLength(1);
    const agent = agentTurns(store)[0];
    expect(agent?.text).toBe("Sure, I can help with that.");
    expect(agent?.latencyDetails).toMatchObject({
      speculative: "used",
      speculative_discarded: 0,
      eot_trigger: "silence_timer",
    });
    const timing = agent?.latencyDetails?.llm_timing?.[0];
    expect(timing?.speculative).toBe(true);
    // The request went out before the end of turn.
    const headStart = (agent?.latencyDetails?.t_end_of_turn ?? 0) - (timing?.t_request ?? 0);
    expect(headStart).toBeGreaterThan(0);
    expect(agent?.latencyDetails?.speculative_head_start_ms).toBe(headStart);
  });

  it("is discarded when the caller speaks again: no tool runs, nothing enters history", async () => {
    const { session, transport, store, llm } = await rig({
      llm: {
        // Every request asks for a tool; only the real turn's may run it.
        script: (req) =>
          Array.isArray(req.messages.at(-1)?.content)
            ? { text: "Saturday at 10 is open." }
            : { toolCalls: [AVAILABILITY] },
        toolTailMs: 0,
      },
      asr: { transcripts: ["Hi, I need a haircut.", "On Saturday please."] },
      session: { speculativeLlm: true, earlyToolStart: true },
    });
    speak(session, 400);
    silence(session, 400); // final 1: speculation 1
    await waitFor(() => llm.requests.length === 1, { label: "speculation 1" });
    await pause(60); // its tool call is buffered, not run
    expect(toolCalls(transport)).toEqual([]);
    speak(session, 400); // the caller keeps talking: speculation 1 is discarded
    silence(session, 400); // final 2: speculation 2 for both lines
    await waitFor(() => llm.requests.length === 2, { label: "speculation 2" });
    silence(session, 600); // end of turn
    await waitFor(() => transport.timings().length === 1, { label: "reply" });
    await session.idle();
    expect(llm.requests[0]?.signal.aborted).toBe(true);
    expect(toolCalls(transport)).toEqual(["check_availability"]); // once, for the real turn
    const agent = agentTurns(store)[0];
    expect(agent?.latencyDetails).toMatchObject({ speculative: "used", speculative_discarded: 1 });
    expect(agent?.latencyDetails?.llm_timing?.[0]).toMatchObject({
      speculative: true,
      discarded: true,
      t_tool_ready: expect.any(Number),
    });
    // The discarded request's words never entered history on their own.
    const userTexts = (llm.requests.at(-1)?.messages ?? [])
      .filter((m) => m.role === "user" && typeof m.content === "string")
      .map((m) => m.content);
    expect(userTexts).toEqual(["Hi, I need a haircut. On Saturday please."]);
    expectPaired(llm.requests.at(-1)?.messages ?? []);
  });

  it("accounts for a discarded request when the caller hangs up before a turn exists", async () => {
    const { session, store, llm, transport } = await rig({
      llm: { toolTailMs: 200, script: () => ({ toolCalls: [AVAILABILITY] }) },
      session: { speculativeLlm: true, earlyToolStart: true },
    });
    speak(session, 400);
    silence(session, 400);
    await waitFor(() => llm.requests.length === 1);
    await session.end();
    expect(llm.requests[0]?.signal.aborted).toBe(true);
    expect(toolCalls(transport)).toEqual([]);
    expect(store.calls.get(session.callId ?? "")).toMatchObject({
      outcome: "abandoned",
      ending: { discardedLlmTiming: [{ speculative: true, discarded: true }] },
    });
  });

  it("does not speculate on a line that sounds unfinished", async () => {
    const { session, llm, transport } = await rig({
      llm: { reply: () => "Which time on Friday?" },
      asr: { transcripts: ["I'd like a haircut this coming Friday at"] },
      session: { speculativeLlm: true },
    });
    speak(session, 400);
    silence(session, 400);
    await pause(60);
    expect(llm.requests).toHaveLength(0);
    silence(session, 600);
    await waitFor(() => transport.timings().length === 1, { label: "reply" });
  });

  it("off (the M6 behavior): the request goes out only at the end of turn", async () => {
    const { session, store, llm, transport } = await rig({
      llm: { reply: () => "Sure." },
      session: { speculativeLlm: false },
    });
    speak(session, 400);
    silence(session, 400);
    await pause(60);
    expect(llm.requests).toHaveLength(0);
    silence(session, 600);
    await waitFor(() => transport.timings().length === 1, { label: "reply" });
    await session.idle();
    const d = agentTurns(store)[0]?.latencyDetails;
    expect(d?.speculative).toBe("off");
    expect(d).not.toHaveProperty("speculative_head_start_ms");
    expect(d?.llm_timing?.[0]?.t_request).toBeGreaterThanOrEqual(d?.t_end_of_turn ?? Infinity);
  });
});

describe("early tool start (EARLY_TOOL_START)", () => {
  const script: FakeLlmOptions["script"] = (req) =>
    Array.isArray(req.messages.at(-1)?.content)
      ? { text: "Saturday at 10 is open." }
      : { text: "Let me check that for you.", toolCalls: [AVAILABILITY] };

  it("runs the tool once, before message stop, with paired history", async () => {
    const { session, transport, store, llm } = await rig({
      llm: { script, toolTailMs: 150 },
      asr: { speechFinal: true },
      session: { earlyToolStart: true },
    });
    speak(session, 400);
    silence(session, 600);
    await waitFor(() => agentTurns(store).length === 1, { timeoutMs: 4000, label: "turn" });
    await session.idle();
    expect(toolCalls(transport)).toEqual(["check_availability"]);
    const agent = agentTurns(store)[0];
    const first = agent?.latencyDetails?.llm_timing?.[0];
    // The tool started before the message finished streaming.
    expect(agent?.tToolStart).toBeLessThan(first?.t_message_stop ?? 0);
    expect(first?.t_tool_ready).not.toBeNull();
    expectPaired(llm.requests[1]?.messages ?? []);
  });

  it("a barge-in between the complete tool call and message stop runs the tool once and keeps history paired", async () => {
    const { session, transport, store, llm } = await rig({
      llm: {
        script: (_req, i) =>
          i === 0
            ? { text: "Let me check that for you.", toolCalls: [AVAILABILITY] }
            : { text: "OK." },
        toolTailMs: 1500,
      },
      asr: {
        speechFinal: true,
        partialEveryMs: 40,
        transcripts: ["Haircut on Saturday.", "Actually wait a second."],
      },
      session: { earlyToolStart: true, bargeInMinWords: 2 },
    });
    speak(session, 400);
    silence(session, 600);
    await waitFor(() => toolCalls(transport).length === 1, { label: "tool ran early" });
    await waitFor(() => session.state === "speaking", { label: "agent audible" });
    speak(session, 300); // barge-in while the round is still streaming
    silence(session, 600);
    await waitFor(() => llm.requests.length === 2, { timeoutMs: 4000, label: "next turn" });
    await session.idle();
    expect(transport.timings()[0]?.endReason).toBe("barge_in");
    expect(toolCalls(transport)).toEqual(["check_availability"]); // never twice
    const history = llm.requests[1]?.messages ?? [];
    expectPaired(history);
    const assistant = history.find((m) => m.role === "assistant");
    expect(
      Array.isArray(assistant?.content) && assistant.content.some((b) => b.type === "tool_use"),
    ).toBe(true);
    expect(agentTurns(store).length).toBeGreaterThanOrEqual(1);
  });

  it("pairs an early tool after a stream error and keeps the next request valid", async () => {
    const { session, transport, llm } = await rig({
      llm: {
        script: (_request, index) =>
          index === 0 ? { toolCalls: [AVAILABILITY] } : { text: "How can I help?" },
      },
      asr: { speechFinal: true },
      session: { earlyToolStart: true },
      wrapLlm: (fake) => ({
        name: fake.name,
        model: fake.model,
        async *stream(request) {
          for await (const event of fake.stream(request)) {
            if (fake.requests.length === 1 && event.type === "end") {
              throw new Error("fake model stream closed before message stop");
            }
            yield event;
          }
        },
      }),
    });
    speak(session, 400);
    silence(session, 600);
    await waitFor(() => transport.timings().length === 2 && session.state === "listening");
    expect(transport.timings()[0]?.endReason).toBe("provider_error");
    speak(session, 400);
    silence(session, 600);
    await waitFor(() => llm.requests.length === 2);
    expect(toolCalls(transport)).toEqual(["check_availability"]);
    expectPaired(llm.requests[1]?.messages ?? []);
  });

  it("off (the M6 behavior): the tool starts only after message stop", async () => {
    const { session, store, transport } = await rig({
      llm: { script, toolTailMs: 150 },
      asr: { speechFinal: true },
      session: { earlyToolStart: false },
    });
    speak(session, 400);
    silence(session, 600);
    await waitFor(() => agentTurns(store).length === 1, { timeoutMs: 4000, label: "turn" });
    await session.idle();
    expect(toolCalls(transport)).toEqual(["check_availability"]);
    const agent = agentTurns(store)[0];
    expect(agent?.tToolStart).toBeGreaterThanOrEqual(
      agent?.latencyDetails?.llm_timing?.[0]?.t_message_stop ?? Infinity,
    );
  });
});

describe("filler timing (FILLER_TIMING)", () => {
  // A fast tool and a slow second model round: the filler timer would fire
  // after the tool result is already back.
  const llm: FakeLlmOptions = {
    firstTokenDelayMs: (i) => (i === 0 ? 20 : 400),
    script: (req) =>
      Array.isArray(req.messages.at(-1)?.content)
        ? { text: "Saturday at 10 is open." }
        : { toolCalls: [AVAILABILITY] },
  };

  it("skips the filler once the tool result is back", async () => {
    const { session, store } = await rig({
      llm,
      asr: { speechFinal: true },
      session: { toolFillerMs: 100, fillerTiming: true },
    });
    speak(session, 400);
    silence(session, 600);
    await waitFor(() => agentTurns(store).length === 1, { timeoutMs: 4000, label: "turn" });
    expect(agentTurns(store)[0]?.fillerSpoken).toBe(false);
    expect(agentTurns(store)[0]?.text).not.toContain(TOOL_FILLER_LINE);
  });

  it("omits the template's silence gap after filler playback has already ended", async () => {
    class SlowAvailability extends MemoryBookingStore {
      override async confirmedBetween(...args: Parameters<MemoryBookingStore["confirmedBetween"]>) {
        await pause(350);
        return super.confirmedBetween(...args);
      }
    }
    async function play(fillerTiming: boolean) {
      const { session, transport, store } = await rig({
        bookings: new SlowAvailability([demoTenant(DEMO_TENANT_ID, DEMO_BUSINESS_CONFIG)]),
        llm: {
          script: () => ({
            toolCalls: [
              { ...AVAILABILITY, input: { ...AVAILABILITY.input, requested_start: "10:00" } },
            ],
          }),
        },
        asr: { speechFinal: true },
        session: { templatedAnswers: true, toolFillerMs: 20, fillerTiming },
      });
      speak(session, 400);
      silence(session, 600);
      await waitFor(() => agentTurns(store).length === 1);
      expect(agentTurns(store)[0]).toMatchObject({
        fillerSpoken: true,
        latencyDetails: { answer_path: "templated" },
      });
      await session.end();
      return transport.audioFrames();
    }

    const oldFrames = await play(false);
    expect(await play(true)).toBeLessThan(oldFrames);
  });

  it("off (the M6 behavior): the filler still plays while the model writes the answer", async () => {
    const { session, store } = await rig({
      llm,
      asr: { speechFinal: true },
      session: { toolFillerMs: 100, fillerTiming: false },
    });
    speak(session, 400);
    silence(session, 600);
    await waitFor(() => agentTurns(store).length === 1, { timeoutMs: 4000, label: "turn" });
    expect(agentTurns(store)[0]?.fillerSpoken).toBe(true);
  });
});

describe("LLM request timing (ADR 0012)", () => {
  it("records each request's first event, first text, tool ready, message stop and tokens, on the fakes too", async () => {
    const { session, store } = await rig({
      llm: {
        effort: null,
        script: (req) =>
          Array.isArray(req.messages.at(-1)?.content)
            ? { text: "Saturday at 10 is open." }
            : { text: "Let me check.", toolCalls: [AVAILABILITY] },
      },
      asr: { speechFinal: true },
    });
    speak(session, 400);
    silence(session, 600);
    await waitFor(() => agentTurns(store).length === 1, { timeoutMs: 4000, label: "turn" });
    const timing = agentTurns(store)[0]?.latencyDetails?.llm_timing ?? [];
    expect(timing).toHaveLength(2);
    const [first, second] = timing;
    expect(first).toMatchObject({ effort: null, thinking_blocks: 0 });
    for (const t of [first, second]) {
      expect(t?.t_first_event).toBeGreaterThanOrEqual(t?.t_request ?? Infinity);
      expect(t?.t_message_stop).toBeGreaterThanOrEqual(t?.t_first_event ?? Infinity);
      expect(t?.output_tokens).toBeGreaterThan(0);
    }
    expect(first?.t_tool_ready).not.toBeNull();
    expect(second?.t_tool_ready).toBeNull();
    expect(second?.t_first_text).not.toBeNull();
  });
});

it("compares first text to fake TTS release p95 with early clauses enabled and disabled", async () => {
  async function p95(earlyClause: boolean) {
    const { session, transport, store } = await rig({
      llm: {
        reply: (index) =>
          [
            "I can help with that; let us find a time for you.",
            "Thanks for checking with us; we can fit you in this week.",
            "I can look for that; Friday morning is currently open.",
          ][index % 3] ?? "",
        tokenDelayMs: 22,
      },
      asr: { speechFinal: true },
      session: { earlyClause },
    });
    for (let i = 0; i < 3; i++) {
      speak(session, 400);
      silence(session, 600);
      await waitFor(() => transport.timings().length === i + 1);
    }
    await session.end();
    const samples = agentTurns(store).map(({ latencyDetails: detail }) => {
      const first = detail?.t_llm_first_text;
      const release = detail?.t_tts_text_release;
      if (first == null || release == null) throw new Error("Missing fake TTS timing");
      return release - first;
    });
    return percentile(samples, 95) ?? Infinity;
  }

  const before = await p95(false);
  expect(await p95(true)).toBeLessThan(before);
});

describe("caller fragments after real-07", () => {
  const first = "My name is Sam Reed, and my number is 317.";
  const last = "555-0112.";

  it("joins phone finals separated by 1.8 seconds on the fake ASR clock", async () => {
    const { session, llm, store } = await rig({
      asr: {
        transcripts: [first, last],
        partialEveryMs: 80,
        speechFinal: true,
        continuationMs: 1300,
        phoneContinuationMs: 2500,
      },
    });
    speak(session, 400);
    silence(session, 300);
    silence(session, 1400);
    expect(llm.requests).toHaveLength(0);
    speak(session, 100);
    silence(session, 300);
    await waitFor(() => agentTurns(store).length === 1);
    const callers = store.turns.filter((t) => t.role === "caller");
    expect(callers).toHaveLength(1);
    expect(callers[0]?.text).toMatch(/317[. ]+555-0112/);
  });

  it("bounds the phone wait when the next final is three seconds away", async () => {
    const { session, llm, store } = await rig({
      asr: {
        transcripts: [first, last],
        partialEveryMs: 80,
        speechFinal: true,
        continuationMs: 1300,
        phoneContinuationMs: 2500,
      },
    });
    speak(session, 400);
    silence(session, 300);
    silence(session, 2600);
    await waitFor(() => agentTurns(store).length === 1);
    expect(llm.requests[0]?.messages.at(-1)?.content).toBe(first);
    speak(session, 100);
    silence(session, 300);
    await waitFor(() => agentTurns(store).length === 2);
    expect(store.turns.filter((t) => t.role === "caller").map((t) => t.text)).toEqual([
      first,
      last,
    ]);
  });

  it.each([false, true])(
    "supersedes the unheard phone reply before the next endpoint (hangup: %s)",
    async (hangup) => {
      const { session, llm, transport, store } = await rig({
        asr: {
          transcripts: [first, last],
          partialEveryMs: 80,
          speechFinal: (index) => index === 0,
          continuationMs: 1300,
          phoneContinuationMs: 2500,
        },
        llm: { firstTokenDelayMs: (index) => (index === 0 ? 1000 : 5) },
      });
      speak(session, 400);
      silence(session, 300);
      silence(session, 2600);
      await waitFor(() => llm.requests.length === 1);
      expect(transport.audioFrames()).toBe(0);
      speak(session, 200);
      silence(session, 300);
      expect(llm.requests[0]?.signal.aborted).toBe(true);
      expect(llm.requests).toHaveLength(1);
      if (hangup) {
        await session.end();
      } else {
        silence(session, 600);
        await waitFor(() => transport.timings().some((t) => t.endReason === "completed"));
      }
      const callers = store.turns.filter((t) => t.role === "caller");
      expect(callers).toHaveLength(1);
      expect(callers[0]?.text).toMatch(/317[. ]+555-0112/);
      if (hangup) {
        expect(callers[0]?.eotTrigger).toBeNull();
        expect(llm.requests).toHaveLength(1);
      } else {
        expect(llm.requests[1]?.messages.map((m) => m.content)).toEqual([callers[0]?.text]);
      }
    },
  );

  it("waits for the rest of the day phrase in scenario 07 before requesting a reply", async () => {
    const { session, llm, store } = await rig({
      asr: {
        transcripts: [
          "What times are available for a haircut and beard trim this",
          "coming Wednesday?",
        ],
        speechFinal: true,
        continuationMs: 1300,
      },
    });
    speak(session, 400);
    silence(session, 950);
    expect(llm.requests).toHaveLength(0);
    speak(session, 200);
    silence(session, 300);
    await waitFor(() => agentTurns(store).length === 1);
    expect(llm.requests[0]?.messages.at(-1)?.content).toBe(
      "What times are available for a haircut and beard trim this coming Wednesday?",
    );
    expect(store.turns.filter((t) => t.role === "caller")).toHaveLength(1);
  });
});

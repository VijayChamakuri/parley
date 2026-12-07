import { DEMO_TENANT_ID } from "@parley/db";
import { DEMO_BUSINESS_CONFIG } from "@parley/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { pinnedCalendarClock } from "../src/bench/calendar";
import { CallSession, FILLER_GAP_MS } from "../src/call-session";
import { createLogger } from "../src/logger";
import { TOOL_FILLER_LINE } from "../src/prompt";
import {
  FakeAsr,
  FakeLlm,
  type FakeLlmOptions,
  FakeTts,
  FakeTtsStream,
  sleep,
} from "../src/providers/fake";
import { FakeSms } from "../src/providers/sms/fake";
import type { LlmMessage } from "../src/providers/types";
import { type BookingStore, demoTenant, MemoryBookingStore } from "../src/tools/booking-store";
import { MemoryTurnStore } from "../src/turn-store";
import { callerTurn, FakeTransport, pause, silence, speak, waitFor } from "./voice-helpers";

// ADR 0008: templated answers replace the model round after an unambiguous
// availability result or a confirmed booking with its text sent.

const SATURDAY = "2030-06-08"; // far enough ahead to stay in the future
const CHECK = {
  name: "check_availability",
  input: { service: "haircut", date: SATURDAY, requested_start: "10:00" },
};

let open: CallSession | undefined;
afterEach(async () => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  await open?.end();
  open = undefined;
});

async function setup(o: {
  llm: FakeLlmOptions;
  templated?: boolean;
  templateHoldMs?: number;
  earlyClause?: boolean;
  bookings?: BookingStore;
  sms?: FakeSms;
  transcripts?: string[];
  toolFillerMs?: number;
  msPerChar?: number;
  calendarDate?: string;
}) {
  const transport = new FakeTransport();
  const llm = new FakeLlm({ firstTokenDelayMs: 5, tokenDelayMs: 1, ...o.llm });
  const tts = new FakeTts({ msPerChar: o.msPerChar ?? 5 });
  const store = new MemoryTurnStore();
  const session = new CallSession({
    tenantId: DEMO_TENANT_ID,
    providers: { mode: "fake", asr: new FakeAsr({ transcripts: o.transcripts }), llm, tts },
    store,
    transport,
    log: createLogger("silent"),
    playbackTailMs: 0,
    tools: {
      bookings:
        o.bookings ?? new MemoryBookingStore([demoTenant(DEMO_TENANT_ID, DEMO_BUSINESS_CONFIG)]),
      sms: o.sms ?? new FakeSms(),
    },
    toolFillerMs: o.toolFillerMs ?? 0,
    templatedAnswers: o.templated ?? true,
    templateHoldMs: o.templateHoldMs ?? 300,
    earlyClause: o.earlyClause,
    calendarNow: o.calendarDate
      ? pinnedCalendarClock(o.calendarDate, "10:00", Date.now())
      : undefined,
  });
  await session.start();
  open = session;
  return { session, transport, llm, tts, store };
}

const completed = (t: FakeTransport) =>
  t.timings().filter((m) => m.endReason === "completed").length;

const said = (t: FakeTransport, turnIdx: number) =>
  t
    .messages("agent.text")
    .filter((m) => m.turnIdx === turnIdx)
    .map((m) => m.delta)
    .join("");

const shape = (messages: LlmMessage[] | undefined) =>
  messages?.map((m) =>
    typeof m.content === "string" ? m.role : `${m.role}:${m.content.map((b) => b.type).join("+")}`,
  );

const lastIsToolResult = (messages: LlmMessage[]) => {
  const last = messages.at(-1);
  return Array.isArray(last?.content) && last.content.at(-1)?.type === "tool_result";
};

/** Checks availability with a requested time; answers in words after the result. */
const availabilityScript: FakeLlmOptions["script"] = (request) =>
  lastIsToolResult(request.messages)
    ? { text: "The model says ten is open." }
    : { text: "Let me check.", toolCalls: [CHECK] };

/** A store whose availability lookups take `delayMs`. */
class SlowStore extends MemoryBookingStore {
  constructor(private readonly delayMs: number) {
    super([demoTenant(DEMO_TENANT_ID, DEMO_BUSINESS_CONFIG)]);
  }
  override async confirmedBetween(...args: Parameters<MemoryBookingStore["confirmedBetween"]>) {
    await sleep(this.delayMs);
    return super.confirmedBetween(...args);
  }
}

describe("template text hold", () => {
  it.each([
    { text: "Sure thing. More detail follows.", chunk: "Sure thing.", at: 380 },
    { text: "I can help; here are more details.", chunk: "I can help;", at: 430 },
  ])(
    "streams the first chunk of a no-tool reply before message stop: $chunk",
    async ({ text, chunk, at }) => {
      vi.useFakeTimers();
      const { session, transport, tts, store } = await setup({
        llm: { reply: () => text, tokenDelayMs: 200 },
        earlyClause: true,
      });
      callerTurn(session);
      await vi.advanceTimersByTimeAsync(at);
      expect(tts.streams[0]?.pushed).toEqual([chunk]);
      await vi.advanceTimersByTimeAsync(45);
      expect(transport.audioFrames()).toBeGreaterThan(0);
      expect(transport.timings()).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(2500);
      expect(store.turns[1]?.text).toBe(text);
      const detail = store.turns[1]?.latencyDetails;
      expect(detail?.t_tts_text_release).toBeLessThan(detail?.llm_timing?.[0]?.t_message_stop ?? 0);
    },
  );

  it("keeps an already streamed preamble when availability starts after the hold expires", async () => {
    vi.useFakeTimers();
    const { session, transport, tts } = await setup({
      llm: { script: availabilityScript, tokenDelayMs: 165, toolTailMs: 500 },
    });
    callerTurn(session);
    await vi.advanceTimersByTimeAsync(425);
    expect(tts.streams[0]?.pushed).toEqual(["Let me check."]);
    expect(transport.messages("tool.call")).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(2000);
    expect(tts.streams[1]?.pushed[0]).toMatch(/^Good news/);
    expect(said(transport, 1)).toMatch(/^Let me check\. Good news/);
  });

  it("streams immediately when TEMPLATE_HOLD_MS is zero and preserves the earlier template path", async () => {
    vi.useFakeTimers();
    const { session, transport, tts } = await setup({
      llm: { script: availabilityScript, tokenDelayMs: 75, toolTailMs: 500 },
      templateHoldMs: 0,
    });
    callerTurn(session);
    await vi.advanceTimersByTimeAsync(220);
    expect(tts.streams[0]?.pushed).toEqual(["Let me check."]);
    expect(transport.messages("tool.call")).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(2000);
    expect(tts.streams[1]?.pushed[0]).toMatch(/^Good news/);
    expect(said(transport, 1)).toMatch(/^Let me check\. Good news/);
  });
});

describe("templated availability answer", () => {
  it("sends the template directly to TTS and keeps tool history paired", async () => {
    const { session, transport, llm, tts, store } = await setup({
      llm: { script: availabilityScript, toolTailMs: 500 },
      transcripts: ["A haircut Saturday at ten?", "Thanks, that's all."],
    });
    callerTurn(session);
    await waitFor(() => completed(transport) === 1, { label: "templated answer" });
    expect(llm.requests).toHaveLength(1);
    expect(said(transport, 1)).toBe(
      "Good news, 10 AM on Saturday, June 8 is open for a haircut. Can I get your name and a mobile number for the text confirmation?",
    );
    expect(tts.streams).toHaveLength(1);
    expect(tts.streams[0]?.pushed).toEqual([
      "Good news, 10 AM on Saturday, June 8 is open for a haircut.",
      "Can I get your name and a mobile number for the text confirmation?",
    ]);
    await session.idle();
    expect(store.turns[1]?.latencyDetails?.answer_path).toBe("templated");
    expect(store.turns[1]?.text).toBe(said(transport, 1));

    // The next model turn sees the template as the assistant's answer.
    callerTurn(session);
    await waitFor(() => completed(transport) === 2, { label: "next turn" });
    const next = llm.requests[1]?.messages;
    expect(shape(next)).toEqual([
      "user",
      "assistant:text+tool_use",
      "user:tool_result",
      "assistant",
      "user",
    ]);
    expect(next?.[3]?.content).toBe(
      "Good news, 10 AM on Saturday, June 8 is open for a haircut. Can I get your name and a mobile number for the text confirmation?",
    );
  });

  it("offers alternatives when the requested time is taken", async () => {
    const bookings = new MemoryBookingStore([demoTenant(DEMO_TENANT_ID, DEMO_BUSINESS_CONFIG)]);
    const tenant = await bookings.getTenant(DEMO_TENANT_ID);
    const start = new Date(`${SATURDAY}T14:00:00Z`); // 10 AM in Indianapolis (EDT)
    await bookings.createBooking({
      tenantId: DEMO_TENANT_ID,
      callId: null,
      customerName: "Other",
      customerPhone: "+13175550199",
      service: "haircut",
      startAt: start,
      endAt: new Date(start.getTime() + 30 * 60_000),
      idempotencyKey: "taken",
    });
    expect(tenant?.timeZone).toBe("America/Indiana/Indianapolis");
    const { session, transport, llm } = await setup({
      llm: { script: availabilityScript },
      bookings,
    });
    callerTurn(session);
    await waitFor(() => completed(transport) === 1);
    expect(llm.requests).toHaveLength(1);
    expect(said(transport, 1)).toBe(
      "Sorry, 10 AM on Saturday, June 8 isn't available for a haircut. I can offer 9:30 AM or 10:30 AM instead. Would either work for you?",
    );
  });

  it("makes two LLM calls when the result is not unambiguous", async () => {
    const script: FakeLlmOptions["script"] = (request) =>
      lastIsToolResult(request.messages)
        ? { text: "Saturday has openings all day." }
        : {
            toolCalls: [
              { name: "check_availability", input: { service: "haircut", date: SATURDAY } },
            ],
          };
    const { session, transport, llm, store } = await setup({ llm: { script } });
    callerTurn(session);
    await waitFor(() => completed(transport) === 1);
    expect(llm.requests).toHaveLength(2);
    expect(said(transport, 1)).toBe("Saturday has openings all day.");
    await session.idle();
    expect(store.turns[1]?.latencyDetails?.answer_path).toBe("model");
  });

  it("records each request's token usage on the turn", async () => {
    const script: FakeLlmOptions["script"] = (request) =>
      lastIsToolResult(request.messages)
        ? { text: "Saturday has openings all day." }
        : {
            toolCalls: [
              { name: "check_availability", input: { service: "haircut", date: SATURDAY } },
            ],
          };
    const usage = (i: number) => ({
      input_tokens: 10 + i,
      cache_read_input_tokens: i * 100,
      cache_creation_input_tokens: 5,
    });
    const { session, transport, store } = await setup({ llm: { script, usage } });
    callerTurn(session);
    await waitFor(() => completed(transport) === 1);
    await session.idle();
    expect(store.turns[1]?.latencyDetails?.llm_usage).toEqual([usage(0), usage(1)]);
  });

  it("TEMPLATED_AVAILABILITY=false keeps the model round", async () => {
    const { session, transport, llm } = await setup({
      llm: { script: availabilityScript },
      templated: false,
    });
    callerTurn(session);
    await waitFor(() => completed(transport) === 1);
    expect(llm.requests).toHaveLength(2);
    expect(said(transport, 1)).toBe("Let me check. The model says ten is open.");
  });

  it("asks only for the name once the caller has given a number (ADR 0009)", async () => {
    const { session, transport, llm } = await setup({
      llm: { script: availabilityScript },
      transcripts: ["Haircut Saturday at ten, you can text 317 555 0100."],
    });
    callerTurn(session);
    await waitFor(() => completed(transport) === 1);
    expect(llm.requests).toHaveLength(1);
    expect(said(transport, 1)).toBe(
      "Good news, 10 AM on Saturday, June 8 is open for a haircut. Can I get your name for the booking?",
    );
  });

  it("leaves a free time to the model once the caller gave both name and number", async () => {
    const { session, transport, llm } = await setup({
      llm: { script: availabilityScript },
      transcripts: ["Haircut Saturday at ten. My name is Sam Reed, my number is 317 555 0100."],
    });
    callerTurn(session);
    await waitFor(() => completed(transport) === 1);
    expect(llm.requests).toHaveLength(2);
  });

  it("barge-in during the templated answer stops it and keeps the history consistent", async () => {
    const script: FakeLlmOptions["script"] = (request, index) =>
      index === 0 ? (availabilityScript?.(request, index) ?? {}) : { text: "Sure." };
    const { session, transport, llm, tts, store } = await setup({
      llm: { script },
      transcripts: ["A haircut Saturday at ten?", "Wait, make it a beard trim."],
      msPerChar: 55,
    });
    callerTurn(session);
    await waitFor(() => session.state === "speaking" && said(transport, 1).includes("Good news"), {
      label: "templated answer playing",
    });
    speak(session, 400);
    expect(transport.messages("playback.stop")).toHaveLength(1);
    expect(transport.timings()[0]).toMatchObject({ endReason: "barge_in", interrupted: true });
    expect(tts.streams.every((t) => t.cancelled)).toBe(true);
    await session.idle();
    expect(store.turns[1]?.latencyDetails?.barge_in_stage).toBe("templated_text");

    await session.idle();
    silence(session, 600);
    await waitFor(() => completed(transport) === 1, { label: "answer after barge-in" });
    expect(llm.requests).toHaveLength(2);
    const history = llm.requests[1]?.messages ?? [];
    expect(shape(history)).toEqual([
      "user",
      "assistant:text+tool_use",
      "user:tool_result",
      "assistant",
      "user",
    ]);
    // Every tool call has its result, and roles alternate.
    expect(history.map((m) => m.role)).toEqual(["user", "assistant", "user", "assistant", "user"]);
    expect(history.at(-1)?.content).toBe("Wait, make it a beard trim.");
  });
});

describe("templated booking confirmation", () => {
  const BOOK = {
    service: "haircut",
    start: `${SATURDAY}T10:00`,
    customer_name: "Sam Lee",
    customer_phone: "317 555 0100",
  };
  /** Books, texts, then answers in words (three model rounds without templates). */
  const bookingScript: FakeLlmOptions["script"] = (request) => {
    const last = request.messages.at(-1);
    const result =
      Array.isArray(last?.content) && last.content.at(-1)?.type === "tool_result"
        ? (JSON.parse((last.content.at(-1) as { content: string }).content) as Record<
            string,
            unknown
          >)
        : null;
    if (!result) return { toolCalls: [{ name: "book_appointment", input: BOOK }] };
    if (typeof result.booking_id === "string" && result.ok) {
      return {
        text: "Thanks, Sam.",
        toolCalls: [{ name: "send_sms_confirmation", input: { booking_id: result.booking_id } }],
      };
    }
    return { text: "The model confirms." };
  };

  it("skips the final model round after a successful booking and text", async () => {
    const { session, transport, llm, store } = await setup({ llm: { script: bookingScript } });
    callerTurn(session);
    await waitFor(() => completed(transport) === 1);
    expect(llm.requests).toHaveLength(2);
    expect(said(transport, 1)).toBe(
      "Thanks, Sam. You're all set, Sam: a haircut on Saturday, June 8 at 10 AM. A confirmation text is on its way to your mobile. Is there anything else I can help with?",
    );
    await session.idle();
    expect(store.turns[1]?.latencyDetails?.answer_path).toBe("templated");
  });

  it("keeps the model round when the text fails", async () => {
    const { session, transport, llm } = await setup({
      llm: { script: bookingScript },
      sms: new FakeSms({ fail: true }),
    });
    callerTurn(session);
    await waitFor(() => completed(transport) === 1);
    expect(llm.requests).toHaveLength(3);
    expect(said(transport, 1)).toBe("Thanks, Sam. The model confirms.");
  });
});

describe("filler with templated answers", () => {
  /** Release time of every TTS push, in order. */
  function recordPushes() {
    const pushes: { text: string; at: number }[] = [];
    const original = FakeTtsStream.prototype.push;
    vi.spyOn(FakeTtsStream.prototype, "push").mockImplementation(function (
      this: FakeTtsStream,
      text: string,
    ) {
      pushes.push({ text, at: Date.now() });
      original.call(this, text);
    });
    return pushes;
  }

  const silentCheck: FakeLlmOptions["script"] = (request) =>
    lastIsToolResult(request.messages) ? { text: "The model answers." } : { toolCalls: [CHECK] };

  it("does not play the filler when the templated answer is ready first", async () => {
    // The model uses the whole silence budget before asking for availability,
    // which would start the filler at once without templates.
    const pushes = recordPushes();
    const { session, transport, llm } = await setup({
      llm: { script: silentCheck, firstTokenDelayMs: 85 },
      toolFillerMs: 50,
    });
    callerTurn(session);
    await waitFor(() => completed(transport) === 1);
    expect(llm.requests).toHaveLength(1);
    expect(pushes.map((p) => p.text)).not.toContain(TOOL_FILLER_LINE);
    expect(transport.timings()[0]).toMatchObject({ fillerSpoken: false });
  });

  it("still plays the early filler when the result needs the model", async () => {
    const script: FakeLlmOptions["script"] = (request) =>
      lastIsToolResult(request.messages)
        ? { text: "Saturday is wide open." }
        : {
            toolCalls: [
              { name: "check_availability", input: { service: "haircut", date: SATURDAY } },
            ],
          };
    const pushes = recordPushes();
    const { session, transport } = await setup({
      llm: { script, firstTokenDelayMs: 85 },
      toolFillerMs: 50,
    });
    callerTurn(session);
    await waitFor(() => completed(transport) === 1);
    expect(pushes.map((p) => p.text)).toEqual([TOOL_FILLER_LINE, "Saturday is wide open."]);
  });

  /** Agent frames as sent, with send time and whether they are pure silence. */
  function recordFrames(transport: FakeTransport) {
    const frames: { at: number; silent: boolean; ms: number }[] = [];
    const original = transport.sendAudio.bind(transport);
    transport.sendAudio = (frame: Uint8Array) => {
      frames.push({
        at: Date.now(),
        silent: frame.every((b) => b === 0),
        ms: frame.byteLength / 32,
      });
      original(frame);
    };
    return frames;
  }

  it("sends the templated answer to TTS before the filler's playback ends (ADR 0009)", async () => {
    // The filler fires 100 ms into a 150 ms lookup, just before the answer is
    // ready, and its audio (30 characters at 20 ms each) lasts 600 ms.
    const pushes = recordPushes();
    const { session, transport, llm, store } = await setup({
      llm: { script: silentCheck },
      bookings: new SlowStore(150),
      toolFillerMs: 100,
      msPerChar: 20,
    });
    callerTurn(session);
    await waitFor(() => completed(transport) === 1, { timeoutMs: 8000 });
    expect(llm.requests).toHaveLength(1);
    const [filler, answer] = pushes;
    expect(filler?.text).toBe(TOOL_FILLER_LINE);
    expect(answer?.text).toMatch(/^Good news/);
    const playbackStart = transport.timings()[0]?.timings.t_playback_start ?? 0;
    const fillerAudioMs = TOOL_FILLER_LINE.length * 20;
    expect(answer?.at ?? Infinity).toBeLessThan(playbackStart + fillerAudioMs);
    // t_answer_audio is the answer's first real frame, after the silence.
    await session.idle();
    const answerAudio = store.turns[1]?.latencyDetails?.t_answer_audio ?? 0;
    expect(answerAudio).toBeGreaterThanOrEqual(playbackStart + fillerAudioMs + FILLER_GAP_MS);
  });

  it(`plays at least ${FILLER_GAP_MS} ms of silence between the filler and the answer`, async () => {
    const { session, transport } = await setup({
      llm: { script: silentCheck },
      bookings: new SlowStore(150),
      toolFillerMs: 100,
      msPerChar: 20,
    });
    const frames = recordFrames(transport);
    callerTurn(session);
    await waitFor(() => completed(transport) === 1, { timeoutMs: 8000 });
    // Filler tone, then one run of silence, then the answer's tone.
    const firstSilent = frames.findIndex((f) => f.silent);
    const answerStart = frames.findIndex((f, i) => i > firstSilent && !f.silent);
    expect(firstSilent).toBeGreaterThan(0);
    expect(answerStart).toBeGreaterThan(firstSilent);
    const gapMs = frames.slice(firstSilent, answerStart).reduce((sum, f) => sum + f.ms, 0);
    expect(gapMs).toBeGreaterThanOrEqual(FILLER_GAP_MS);
    expect(frames.slice(answerStart).some((f) => f.silent)).toBe(false);
  });

  it("a barge-in while the answer is buffered behind the filler cancels every stream (ADR 0009)", async () => {
    const pushes = recordPushes();
    const { session, transport, llm, tts, store } = await setup({
      llm: { script: silentCheck },
      bookings: new SlowStore(150),
      toolFillerMs: 100,
      msPerChar: 60, // the filler plays for 1.8 s, so the answer is buffered
      transcripts: ["A haircut Saturday at ten?", "Wait, actually make it Friday."],
    });
    callerTurn(session);
    await waitFor(() => session.state === "speaking", { label: "filler playing" });
    await pause(300); // the lookup is done; the answer is in TTS behind the filler
    expect(pushes.map((p) => p.text)).toEqual([
      TOOL_FILLER_LINE,
      expect.stringMatching(/^Good news/),
      expect.any(String),
    ]);
    expect(tts.streams).toHaveLength(2);
    const before = transport.log.length;
    speak(session, 400);
    // Synchronously: playback.stop sent and every TTS stream cancelled.
    expect(transport.messages("playback.stop")).toHaveLength(1);
    expect(tts.streams.every((t) => t.cancelled)).toBe(true);
    expect(
      transport.log
        .slice(before)
        .some((e) => e.kind === "json" && e.message.type === "playback.stop"),
    ).toBe(true);
    await pause(100);
    expect(llm.requests).toHaveLength(1);
    await session.idle();
    expect(store.turns[1]?.endReason).toBe("barge_in");
    expect(store.turns[1]?.latencyDetails?.barge_in_stage).toBe("template_wait");
    expect(store.turns[1]?.latencyDetails?.t_answer_audio ?? null).toBeNull();
  });
});

describe("time to answer (ADR 0009)", () => {
  it("marks the answer's first audio, not the 'let me check' line, on each path", async () => {
    const answerAudio = async (o: Parameters<typeof setup>[0]) => {
      const { session, transport, store } = await setup({ msPerChar: 10, ...o });
      callerTurn(session);
      await waitFor(() => completed(transport) === 1, { timeoutMs: 5000 });
      await session.idle();
      const t = transport.timings()[0]?.timings;
      const d = store.turns[1]?.latencyDetails;
      await session.end();
      open = undefined;
      return { start: t?.t_playback_start ?? 0, answer: d?.t_answer_audio ?? null, d };
    };

    // No tool: the answer is the first audio.
    const plain = await answerAudio({ llm: { reply: () => "Hello there." } });
    expect(plain.answer).toBe(plain.start);

    // The template goes first. The preliminary model text never enters TTS.
    const templated = await answerAudio({ llm: { script: availabilityScript } });
    expect(templated.d?.answer_path).toBe("templated");
    expect(templated.answer).toBe(templated.start);

    // Model after a tool: the second round's text is the answer.
    const model = await answerAudio({ llm: { script: availabilityScript }, templated: false });
    expect(model.d?.answer_path).toBe("model");
    expect(model.answer).toBeGreaterThanOrEqual(model.start + 100);
  });
});

describe("closed day (ADR 0009, 09-outside-hours)", () => {
  // ADR 0009 amendment: on a Sunday, "this coming Sunday" is today, and the
  // shop is closed. The agent checks the day the caller named and offers a
  // time on the next open day in the same reply, without asking which day.
  const PINNED_SUNDAY = "2030-06-16";
  const todayOf = (request: { systemContext?: string }) =>
    /(\d{4}-\d{2}-\d{2}) \(today\)/.exec(request.systemContext ?? "")?.[1];
  /** Resolves "this coming Sunday" to today when today is a Sunday, as the prompt asks. */
  const comingSunday: FakeLlmOptions["script"] = (request, index) => {
    if (index > 0) {
      // The model path: offer the first next-open start from the tool result.
      const result = JSON.parse(
        String(
          request.messages
            .flatMap((m) => (Array.isArray(m.content) ? m.content : []))
            .find((b) => b.type === "tool_result")?.content,
        ),
      ) as { next_open_day: string; next_open_starts: string[] };
      return {
        text: `We're closed that day. Would ${result.next_open_starts[0]} on ${result.next_open_day} work?`,
      };
    }
    const today = todayOf(request);
    return {
      toolCalls: [{ name: "check_availability", input: { service: "haircut", date: today } }],
    };
  };

  it('offers a time on the next open day for "this coming Sunday" said on a Sunday', async () => {
    const { session, transport, llm } = await setup({
      llm: { script: comingSunday },
      transcripts: ["A haircut this coming Sunday?"],
      calendarDate: PINNED_SUNDAY,
    });
    callerTurn(session);
    await waitFor(() => completed(transport) === 1);
    expect(llm.requests[0]?.systemContext).toContain(`Sunday, ${PINNED_SUNDAY} (today)`);
    expect(said(transport, 1)).toBe(
      "We're closed on Sundays. Would 9 AM on Tuesday, June 18 work for you?",
    );
    expect(said(transport, 1)).not.toMatch(/which day/i);
  });

  it("gives the model path the next open day and its starts in the same turn", async () => {
    const { session, transport, llm } = await setup({
      llm: { script: comingSunday },
      transcripts: ["A haircut this coming Sunday?"],
      calendarDate: PINNED_SUNDAY,
      templated: false,
    });
    callerTurn(session);
    await waitFor(() => completed(transport) === 1);
    expect(llm.requests).toHaveLength(2);
    const result = JSON.parse(
      String(
        llm.requests[1]?.messages
          .flatMap((m) => (Array.isArray(m.content) ? m.content : []))
          .find((b) => b.type === "tool_result")?.content,
      ),
    );
    expect(result).toMatchObject({
      ok: true,
      date: PINNED_SUNDAY,
      open: false,
      next_open_date: "2030-06-18",
    });
    expect(result.next_open_starts[0]).toBe("09:00");
    expect(said(transport, 1)).toBe("We're closed that day. Would 09:00 on Tuesday, June 18 work?");
  });

  it("offers a concrete time on the next open date, records the offer, and keeps the history consistent", async () => {
    const SUNDAY = "2030-06-09";
    const script: FakeLlmOptions["script"] = (_request, index) =>
      index === 0
        ? {
            toolCalls: [
              {
                name: "check_availability",
                input: { service: "haircut", date: SUNDAY, requested_start: "10:00" },
              },
            ],
          }
        : { text: "Sure." };
    const { session, transport, llm, store } = await setup({
      llm: { script },
      transcripts: ["A haircut Sunday at ten?", "Thanks, I'm just checking."],
    });
    callerTurn(session);
    await waitFor(() => completed(transport) === 1);
    expect(llm.requests).toHaveLength(1);
    const answer = "We're closed on Sundays. Would 10 AM on Tuesday, June 11 work for you?";
    expect(said(transport, 1)).toBe(answer);
    await session.idle();
    expect(store.turns[1]?.latencyDetails).toMatchObject({
      answer_path: "templated",
      offered_starts: ["10:00"],
    });

    callerTurn(session);
    await waitFor(() => completed(transport) === 2);
    const next = llm.requests[1]?.messages;
    expect(shape(next)).toEqual([
      "user",
      "assistant:tool_use",
      "user:tool_result",
      "assistant",
      "user",
    ]);
    expect(next?.[3]?.content).toBe(answer);
  });
});

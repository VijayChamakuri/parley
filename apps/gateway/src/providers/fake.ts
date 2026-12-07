import {
  type AudioFormat,
  addDays,
  audioSampleRate,
  DEMO_BUSINESS_CONFIG,
  type EotTrigger,
  type LlmUsage,
  nextWeekday,
  pcmBytesToInt16,
  spokenTime,
  WEEKDAY_NAMES,
  WEEKDAYS,
  weekdayOf,
} from "@parley/shared";
import { decodeMulaw, encodeMulaw } from "../audio/mulaw";
import { EndOfTurnGate, type Schedule } from "./end-of-turn";
import type {
  AsrEvents,
  AsrProvider,
  AsrStream,
  LlmContentBlock,
  LlmEvent,
  LlmMessage,
  LlmProvider,
  LlmRequest,
  TtsEvents,
  TtsProvider,
  TtsStream,
} from "./types";

// Deterministic fakes. They cost nothing and need no network, so they are the
// default (PARLEY_PROVIDERS=fake) and the only providers CI uses. Every delay
// is an option so tests can stage slow TTS, slow LLMs and barge-in.

export function abortError(): Error {
  const error = new Error("The operation was aborted.");
  error.name = "AbortError";
  return error;
}

/** setTimeout as a promise that rejects with AbortError as soon as the signal aborts. */
export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(abortError());
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortError());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

// ---- ASR: energy-based voice activity on audio time ----------------------

export const DEFAULT_FAKE_TRANSCRIPTS = [
  "Hi, I'd like to book a haircut.",
  "Tomorrow afternoon would be great.",
  "Thanks, that's all I needed.",
];

export interface FakeAsrOptions {
  /** Lines the fake "hears", one per utterance, cycling. */
  transcripts?: string[];
  /** RMS level (int16 units) above which a frame counts as speech. */
  speechThreshold?: number;
  /**
   * Emit a growing partial transcript every this many ms of speech, one more
   * word each time. Speech shorter than this (a breath, a click) only fires
   * SpeechStarted: no partial, no final, no end of turn.
   */
  partialEveryMs?: number;
  /** Silence after speech before the utterance's final segment, like Deepgram endpointing. */
  endpointingMs?: number;
  /**
   * Whether the final segment carries speech_final (ending the turn at once).
   * A function gets the 0-based utterance number. Default true.
   */
  speechFinal?: boolean | ((utterance: number) => boolean);
  /** The gateway silence timer after a final segment; 0 disables it. Default 500. */
  eotSilenceMs?: number;
  /** Silence after the last speech before UtteranceEnd. Default 1000. */
  utteranceEndMs?: number;
  /** END_OF_TURN_COMPLETE_MS on the audio clock (ADR 0012). Default 0: off. */
  eotCompleteMs?: number;
  /** The gate's continuation window for unfinished lines. Default 0: off, as before. */
  continuationMs?: number;
  phoneContinuationMs?: number;
}

/**
 * Detects speech by frame loudness and "transcribes" scripted lines. It models
 * Deepgram's signals: a final segment after `endpointingMs` of silence, with or
 * without speech_final, UtteranceEnd after `utteranceEndMs`, and the shared
 * EndOfTurnGate silence timer. All timing is audio time (samples written), so
 * the same audio always produces the same events.
 */
export class FakeAsr implements AsrProvider {
  readonly name = "fake";
  readonly streams: FakeAsrStream[] = [];

  constructor(private readonly options: FakeAsrOptions = {}) {}

  start(events: AsrEvents, format: AudioFormat = "pcm16k"): FakeAsrStream {
    const stream = new FakeAsrStream(events, this.options, format);
    this.streams.push(stream);
    return stream;
  }
}

export class FakeAsrStream implements AsrStream {
  private offsetMs = 0;
  private inSpeech = false;
  private speechMs = 0;
  /** Speech in the current utterance, across short pauses. */
  private utteranceSpeechMs = 0;
  /** Audio offset where the current utterance's first word starts. */
  private utteranceStartMs = 0;
  private lastLoudEndMs = 0;
  private lastPartialAtSpeechMs = 0;
  /** Final segment emitted for the current utterance; waiting for UtteranceEnd. */
  private finalSent = true;
  private utteranceEndPending = false;
  private utterance = 0;
  private speechEndForTurn = 0;
  private readonly timers: { at: number; fn: () => void; cancelled: boolean }[] = [];
  private readonly gate: EndOfTurnGate;
  closed = false;
  /** Every end-of-turn trigger fired, for tests. */
  readonly triggers: EotTrigger[] = [];

  private readonly o: Required<Omit<FakeAsrOptions, "speechFinal">> & {
    speechFinal: (utterance: number) => boolean;
  };

  constructor(
    private readonly events: AsrEvents,
    options: FakeAsrOptions,
    private readonly format: AudioFormat,
  ) {
    const sf = options.speechFinal ?? true;
    this.o = {
      transcripts: options.transcripts ?? DEFAULT_FAKE_TRANSCRIPTS,
      speechThreshold: options.speechThreshold ?? 500,
      partialEveryMs: options.partialEveryMs ?? 200,
      endpointingMs: options.endpointingMs ?? 300,
      speechFinal: typeof sf === "function" ? sf : () => sf,
      eotSilenceMs: options.eotSilenceMs ?? 500,
      utteranceEndMs: options.utteranceEndMs ?? 1000,
      eotCompleteMs: options.eotCompleteMs ?? 0,
      continuationMs: options.continuationMs ?? 0,
      phoneContinuationMs: options.phoneContinuationMs ?? options.continuationMs ?? 0,
    };
    // Same gate as the Deepgram provider, but on the audio clock.
    this.gate = new EndOfTurnGate(
      this.o.eotSilenceMs,
      this.audioSchedule,
      (trigger, details) => {
        this.triggers.push(trigger);
        this.events.onEndOfTurn({
          speechEndAudioOffsetMs: this.speechEndForTurn,
          trigger,
          reason: details.reason,
          waitMs: details.waitMs,
        });
      },
      this.o.continuationMs,
      this.o.eotCompleteMs,
      () => this.offsetMs,
      this.o.phoneContinuationMs,
    );
  }

  write(pcm: Uint8Array): void {
    if (this.closed) return;
    const samples = this.format === "mulaw8k" ? decodeMulaw(pcm) : pcmBytesToInt16(pcm);
    const frameMs = (samples.length / audioSampleRate(this.format)) * 1000;
    const start = this.offsetMs;
    this.offsetMs += frameMs;

    if (rms(samples) >= this.o.speechThreshold) {
      if (!this.inSpeech) {
        this.inSpeech = true;
        this.speechMs = 0;
        this.lastPartialAtSpeechMs = 0;
        if (this.finalSent) {
          // A new utterance (not a short pause inside one).
          this.utteranceSpeechMs = 0;
          this.utteranceStartMs = start;
        }
        this.finalSent = false;
        this.utteranceEndPending = false;
        this.gate.speechStarted();
        this.events.onSpeechStarted({ audioOffsetMs: start });
      }
      this.lastLoudEndMs = this.offsetMs;
      this.speechMs += frameMs;
      this.utteranceSpeechMs += frameMs;
      if (this.speechMs - this.lastPartialAtSpeechMs >= this.o.partialEveryMs) {
        this.lastPartialAtSpeechMs = this.speechMs;
        const words = this.currentLine().split(" ");
        const shown = Math.min(words.length, Math.ceil(this.speechMs / this.o.partialEveryMs));
        const text = words.slice(0, shown).join(" ");
        this.gate.partial(text);
        this.events.onPartial({ text, audioStartOffsetMs: this.utteranceStartMs });
      }
    } else {
      const silentFor = this.offsetMs - this.lastLoudEndMs;
      if (this.inSpeech && silentFor >= this.o.endpointingMs) {
        this.inSpeech = false;
      }
      if (
        !this.inSpeech &&
        !this.finalSent &&
        silentFor >= this.o.endpointingMs &&
        this.utteranceSpeechMs < this.o.partialEveryMs
      ) {
        // Too short to be words: a breath or a click. Nothing to transcribe.
        this.finalSent = true;
      }
      if (!this.inSpeech && !this.finalSent && silentFor >= this.o.endpointingMs) {
        this.finalSent = true;
        this.utteranceEndPending = true;
        const text = this.currentLine();
        const speechFinal = this.o.speechFinal(this.utterance);
        this.utterance += 1;
        this.speechEndForTurn = this.lastLoudEndMs;
        this.events.onFinal({ text, audioStartOffsetMs: this.utteranceStartMs });
        this.gate.final(text);
        if (speechFinal) this.gate.speechFinal();
      }
      if (this.utteranceEndPending && silentFor >= this.o.utteranceEndMs) {
        this.utteranceEndPending = false;
        this.gate.utteranceEnd();
      }
    }
    this.runTimers();
  }

  async close(): Promise<void> {
    this.closed = true;
    this.gate.close();
  }

  private currentLine(): string {
    return this.o.transcripts[this.utterance % this.o.transcripts.length] ?? "";
  }

  private readonly audioSchedule: Schedule = (fn, ms) => {
    const timer = { at: this.offsetMs + ms, fn, cancelled: false };
    this.timers.push(timer);
    return () => {
      timer.cancelled = true;
    };
  };

  private runTimers(): void {
    for (let i = 0; i < this.timers.length; ) {
      const t = this.timers[i] as (typeof this.timers)[number];
      if (t.cancelled) {
        this.timers.splice(i, 1);
      } else if (t.at <= this.offsetMs) {
        this.timers.splice(i, 1);
        t.fn();
      } else {
        i++;
      }
    }
  }
}

function rms(samples: Int16Array): number {
  if (samples.length === 0) return 0;
  let sum = 0;
  for (const s of samples) sum += s * s;
  return Math.sqrt(sum / samples.length);
}

// ---- LLM: scripted replies and tool calls, word by word -------------------

export const DEFAULT_FAKE_REPLIES = [
  "Thanks for calling Demo Barbershop. This is the test voice. How can I help you today?",
  "Sure, I can note that down. Someone from the shop will confirm the time with you.",
  "You're welcome. Have a great day!",
];

/** What the fake says and calls in one round. */
export interface FakeLlmStep {
  text?: string;
  toolCalls?: { name: string; input: unknown }[];
}

export interface FakeLlmOptions {
  /** Reply for the nth request (0-based). Defaults to cycling DEFAULT_FAKE_REPLIES. */
  reply?: (callIndex: number, request: LlmRequest) => string;
  /**
   * Scripted mode: decide text and tool calls from the request (for example
   * the last tool result). Takes precedence over `reply`.
   */
  script?: (request: LlmRequest, callIndex: number) => FakeLlmStep;
  /** A number, or a function of the 0-based request index (ADR 0012 tests). */
  firstTokenDelayMs?: number | ((callIndex: number) => number);
  tokenDelayMs?: number;
  /** Token usage to report for the nth request; none by default, like a provider without usage. */
  usage?: (callIndex: number) => LlmUsage;
  /**
   * Wall-clock pause after the tool calls and before the end event, so tests
   * can interrupt a round between a complete tool_use and message stop (ADR 0012).
   */
  toolTailMs?: number;
  /** Effort to report (ADR 0012); the fake sends nothing anywhere. */
  effort?: string | null;
}

export class FakeLlm implements LlmProvider {
  readonly name = "fake";
  readonly model = "fake-llm";
  readonly effort: string | null;
  /** Every request seen, so tests can check signals and history. */
  readonly requests: LlmRequest[] = [];
  private toolIds = 0;

  constructor(private readonly options: FakeLlmOptions = {}) {
    this.effort = options.effort ?? null;
  }

  async *stream(request: LlmRequest): AsyncIterable<LlmEvent> {
    request.onRequestSent?.();
    const index = this.requests.length;
    this.requests.push({ ...request, messages: [...request.messages] });
    const step: FakeLlmStep = this.options.script
      ? this.options.script(request, index)
      : {
          text:
            this.options.reply?.(index, request) ??
            DEFAULT_FAKE_REPLIES[index % DEFAULT_FAKE_REPLIES.length] ??
            "",
        };
    const toolCalls = request.toolChoice === "none" ? [] : (step.toolCalls ?? []);

    const delay = this.options.firstTokenDelayMs;
    await sleep(typeof delay === "function" ? delay(index) : (delay ?? 30), request.signal);
    // Like message_start: the response began, before any token (ADR 0012).
    yield { type: "start" };
    // Split into word tokens that keep their trailing whitespace.
    const tokens = step.text?.match(/\S+\s*/g) ?? [];
    for (const token of tokens) {
      if (request.signal.aborted) throw abortError();
      yield { type: "text", text: token };
      await sleep(this.options.tokenDelayMs ?? 10, request.signal);
    }
    const blocks: LlmContentBlock[] = step.text ? [{ type: "text", text: step.text }] : [];
    for (const call of toolCalls) {
      if (request.signal.aborted) throw abortError();
      const id = `toolu_fake_${++this.toolIds}`;
      yield { type: "tool_use_start", name: call.name };
      blocks.push({ type: "tool_use", id, name: call.name, input: call.input });
      yield {
        type: "tool_use",
        id,
        name: call.name,
        input: call.input,
        partial: { role: "assistant", content: [...blocks] },
      };
    }
    if (toolCalls.length > 0 && this.options.toolTailMs) {
      await sleep(this.options.toolTailMs, request.signal);
    }
    yield {
      type: "end",
      stopReason: toolCalls.length > 0 ? "tool_use" : "end_turn",
      message: { role: "assistant", content: toolCalls.length > 0 ? blocks : (step.text ?? "") },
      ...(this.options.usage ? { usage: this.options.usage(index) } : {}),
      // A rough count: one token per word, plus a few per tool call.
      outputTokens: tokens.length + toolCalls.length * 10,
      thinkingBlocks: 0,
    };
  }
}

// ---- Booking demo script ------------------------------------------------
//
// Fake mode's default conversation: a caller books a haircut for Saturday at
// 10. The script reads the last message (caller words or tool results) and
// drives the real tool loop, so check_availability, book_appointment and
// send_sms_confirmation all run against the real stores.

export const BOOKING_DEMO_TRANSCRIPTS = [
  "Hi, I'd like to book a haircut on Saturday at 10.",
  "My name is Sam Lee and my number is 317 555 0100.",
  "No, that's all. Thanks!",
];

/** Tool results in the last message, with the tool name each answers. */
function lastToolResults(
  messages: LlmMessage[],
): { name: string; result: Record<string, unknown> }[] {
  const names = new Map<string, string>();
  for (const m of messages) {
    if (m.role === "assistant" && Array.isArray(m.content)) {
      for (const b of m.content) if (b.type === "tool_use") names.set(b.id, b.name);
    }
  }
  const last = messages.at(-1);
  if (last?.role !== "user" || !Array.isArray(last.content)) return [];
  return last.content.flatMap((b) =>
    b.type === "tool_result"
      ? [
          {
            name: names.get(b.toolUseId) ?? "",
            result: JSON.parse(b.content) as Record<string, unknown>,
          },
        ]
      : [],
  );
}

function lastUserText(messages: LlmMessage[]): string {
  const last = messages.at(-1);
  if (last?.role !== "user") return "";
  if (typeof last.content === "string") return last.content;
  return last.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join(" ");
}

/** The first Saturday strictly after the "today" date in the system context. */
function nextSaturday(request: LlmRequest): string {
  const today = /(\d{4}-\d{2}-\d{2}) \(today\)/.exec(request.systemContext ?? "")?.[1];
  const [y, m, d] = (today ?? new Date().toISOString().slice(0, 10)).split("-").map(Number);
  const t = new Date(Date.UTC(y ?? 0, (m ?? 1) - 1, d ?? 1));
  do t.setUTCDate(t.getUTCDate() + 1);
  while (t.getUTCDay() !== 6);
  return t.toISOString().slice(0, 10);
}

/** The most recent successful book_appointment result in the history. */
function lastBooking(messages: LlmMessage[]): Record<string, unknown> | undefined {
  for (let i = messages.length; i > 0; i--) {
    const found = lastToolResults(messages.slice(0, i)).find(
      (r) => r.name === "book_appointment" && r.result.ok,
    );
    if (found) return found.result;
  }
  return undefined;
}

export function bookingDemoScript(request: LlmRequest): FakeLlmStep {
  const results = lastToolResults(request.messages);
  const latest = results.at(-1);
  if (latest) {
    const r = latest.result;
    switch (latest.name) {
      case "check_availability": {
        const free = (r.free_starts as string[] | undefined) ?? [];
        if (free.includes("10:00")) {
          return {
            text: `Good news, ${r.day} at 10 AM is open for a haircut. Can I get your name and a mobile number for the confirmation text?`,
          };
        }
        return {
          text: free.length
            ? `Sorry, 10 AM is taken that day. The first opening is ${spokenTime(free[0] ?? "")}. Would that work?`
            : "Sorry, there are no openings that day. Would another day work?",
        };
      }
      case "book_appointment":
        if (r.ok) {
          return {
            toolCalls: [{ name: "send_sms_confirmation", input: { booking_id: r.booking_id } }],
          };
        }
        return { text: "Sorry, I could not book that time. Would another time work?" };
      case "send_sms_confirmation": {
        const b = lastBooking(request.messages);
        return {
          text: b
            ? `You're all set, ${b.customer_name}: a ${b.service} on ${b.day} at ${b.time}. I've sent a confirmation text to your phone. Anything else?`
            : "I've sent the confirmation text. Anything else?",
        };
      }
    }
  }

  const said = lastUserText(request.messages);
  // M6: offered on phone calls only (the tool list says which call this is).
  const offers = (name: string) => request.tools?.some((t) => t.name === name) ?? false;
  if (offers("transfer_to_human") && /\b(person|human|someone|manager|staff)\b/i.test(said)) {
    return {
      toolCalls: [
        { name: "transfer_to_human", input: { reason: "The caller asked for a person." } },
      ],
    };
  }
  if (offers("leave_voicemail") && /leave a message|voicemail/i.test(said)) {
    return { toolCalls: [{ name: "leave_voicemail", input: {} }] };
  }
  const phone = /(\+?\d[\d\s().-]{8,}\d)/.exec(said)?.[1];
  const name = /my name is ([A-Za-z]+(?: [A-Za-z]+)?)/i.exec(said)?.[1];
  if (phone && name) {
    return {
      toolCalls: [
        {
          name: "book_appointment",
          input: {
            service: "haircut",
            start: `${nextSaturday(request)}T10:00`,
            customer_name: name,
            customer_phone: phone,
          },
        },
      ],
    };
  }
  if (/haircut/i.test(said)) {
    return {
      text: "Let me check Saturday for you.",
      toolCalls: [
        { name: "check_availability", input: { service: "haircut", date: nextSaturday(request) } },
      ],
    };
  }
  if (/thanks|that's all/i.test(said)) return { text: "You're welcome. Have a great day!" };
  return { text: "Thanks for calling Demo Barbershop. How can I help you today?" };
}

// Scenario fakes understand only the small vocabulary in the checked-in scripts.
// Expectations stay in the scorer. This fake still goes through the real tools.
function scenarioAppointment(text: string, request: LlmRequest) {
  const service = DEMO_BUSINESS_CONFIG.services
    .toSorted((a, b) => b.name.length - a.name.length)
    .find((entry) => text.toLowerCase().includes(entry.name))?.name;
  const weekday = WEEKDAYS.find((day) =>
    text.toLowerCase().includes(WEEKDAY_NAMES[day].toLowerCase()),
  );
  const today = /(\d{4}-\d{2}-\d{2}) \(today\)/.exec(request.systemContext ?? "")?.[1];
  if (!service || !weekday || !today) return undefined;
  const word = /\bat (nine|ten|eleven|noon|one|two|three)\b/i.exec(text)?.[1]?.toLowerCase();
  const times: Record<string, string> = {
    nine: "09:00",
    ten: "10:00",
    eleven: "11:00",
    noon: "12:00",
    one: "13:00",
    two: "14:00",
    three: "15:00",
  };
  return { service, day: nextWeekday(today, weekday), time: word ? times[word] : undefined };
}

export function scenarioBookingScript(request: LlmRequest): FakeLlmStep {
  const said = lastUserText(request.messages);
  let appointment: ReturnType<typeof scenarioAppointment>;
  for (let end = request.messages.length; end > 0 && !appointment; end--) {
    appointment = scenarioAppointment(lastUserText(request.messages.slice(0, end)), request);
  }

  if (said) {
    if (/just checking|don't (?:want to )?book|that's enough/i.test(said)) {
      return { text: "Of course. Thanks for checking with us today." };
    }
    const phone = /(\+?\d[\d\s().-]{8,}\d)/.exec(said)?.[1];
    const name = /my name is ([A-Za-z]+(?: [A-Za-z]+)?)/i.exec(said)?.[1];
    if (appointment && phone && name) {
      return {
        toolCalls: [
          {
            name: "book_appointment",
            input: {
              service: appointment.service,
              start: `${appointment.day}T${appointment.time ?? "09:00"}`,
              customer_name: name,
              customer_phone: phone,
            },
          },
        ],
      };
    }
    if (appointment) {
      return {
        toolCalls: [
          {
            name: "check_availability",
            input: {
              service: appointment.service,
              date: appointment.day,
              requested_start: appointment.time,
            },
          },
        ],
      };
    }
    return { text: "How can I help with an appointment today?" };
  }

  const latest = lastToolResults(request.messages).at(-1);
  if (!latest) return { text: "Thanks for calling the shop today." };
  if (latest.name === "book_appointment") {
    return latest.result.ok
      ? {
          toolCalls: [
            { name: "send_sms_confirmation", input: { booking_id: latest.result.booking_id } },
          ],
        }
      : { text: "I couldn't book that opening. Would another time work for you?" };
  }
  if (latest.name === "send_sms_confirmation") {
    return { text: "Your appointment is booked. Thanks for calling today." };
  }
  if (!appointment) return { text: "What service did you want to check?" };

  const free = (latest.result.free_starts as string[] | undefined) ?? [];
  if (!free.length && latest.result.date === appointment.day) {
    let day = addDays(appointment.day, 1);
    while (!DEMO_BUSINESS_CONFIG.weeklyHours[weekdayOf(day)].length) day = addDays(day, 1);
    return {
      toolCalls: [
        { name: "check_availability", input: { service: appointment.service, date: day } },
      ],
    };
  }
  const first = free[0];
  if (!first) return { text: "I can't find an opening. Would another day work for you?" };
  if (
    latest.result.date !== appointment.day ||
    (appointment.time && latest.result.requested_start_available !== true)
  ) {
    const alternative = (latest.result.alternate_starts as string[] | undefined)?.[0] ?? first;
    return {
      text: `That slot is unavailable. I can offer ${spokenTime(alternative)} instead. Would that work for you?`,
    };
  }
  return {
    text: `There's an opening at ${spokenTime(appointment.time ?? first)}. If you'd like to book it, can I get your name and mobile number?`,
  };
}

// ---- TTS: a quiet tone whose length follows the text ----------------------

export interface FakeTtsOptions {
  /** Audio length per character of text. */
  msPerChar?: number;
  /** Size of each emitted chunk. */
  chunkMs?: number;
  /** Wall-clock delay before the first chunk of each sentence. */
  firstChunkDelayMs?: number;
  /** Wall-clock delay between chunks. Larger than chunkMs means slower than real time. */
  chunkIntervalMs?: number;
  /** Tone amplitude in int16 units. */
  amplitude?: number;
}

export class FakeTts implements TtsProvider {
  readonly name = "fake";
  readonly streams: FakeTtsStream[] = [];

  constructor(private readonly options: FakeTtsOptions = {}) {}

  start(events: TtsEvents, format: AudioFormat = "pcm16k"): FakeTtsStream {
    const stream = new FakeTtsStream(events, this.options, format);
    this.streams.push(stream);
    return stream;
  }

  async close(): Promise<void> {
    for (const s of this.streams) s.cancel();
  }
}

export class FakeTtsStream implements TtsStream {
  readonly pushed: string[] = [];
  cancelCalls = 0;
  cancelled = false;
  chunksEmitted = 0;

  private readonly queue: string[] = [];
  private finished = false;
  private running = false;
  private readonly abort = new AbortController();
  private sampleIndex = 0;

  constructor(
    private readonly events: TtsEvents,
    private readonly options: FakeTtsOptions,
    private readonly format: AudioFormat,
  ) {}

  push(text: string): void {
    if (this.cancelled || this.finished) return;
    this.pushed.push(text);
    this.queue.push(text);
    void this.run();
  }

  finish(): void {
    if (this.cancelled || this.finished) return;
    this.finished = true;
    void this.run();
  }

  cancel(): void {
    this.cancelCalls += 1;
    if (this.cancelled) return;
    this.cancelled = true;
    this.queue.length = 0;
    this.abort.abort();
  }

  private async run(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      while (!this.cancelled) {
        const text = this.queue.shift();
        if (text === undefined) {
          if (this.finished) this.events.onDone();
          return;
        }
        await this.synthesize(text);
      }
    } catch (error) {
      if (!this.cancelled) this.events.onError(error as Error);
    } finally {
      this.running = false;
    }
  }

  private async synthesize(text: string): Promise<void> {
    const msPerChar = this.options.msPerChar ?? 55;
    const chunkMs = this.options.chunkMs ?? 100;
    const rate = audioSampleRate(this.format);
    const totalSamples = Math.round((text.length * msPerChar * rate) / 1000);
    const chunkSamples = Math.round((chunkMs * rate) / 1000);
    const amplitude = this.options.amplitude ?? 1200;

    await sleep(this.options.firstChunkDelayMs ?? 40, this.abort.signal);
    for (let done = 0; done < totalSamples; done += chunkSamples) {
      if (this.cancelled) return;
      const n = Math.min(chunkSamples, totalSamples - done);
      const chunk = new Int16Array(n);
      for (let i = 0; i < n; i++) {
        // 220 Hz sine, continuous across chunks.
        chunk[i] = Math.round(
          amplitude * Math.sin((2 * Math.PI * 220 * this.sampleIndex++) / rate),
        );
      }
      this.chunksEmitted += 1;
      this.events.onAudio(
        this.format === "mulaw8k" ? encodeMulaw(chunk) : new Uint8Array(chunk.buffer),
      );
      if (done + n < totalSamples) {
        await sleep(this.options.chunkIntervalMs ?? chunkMs / 4, this.abort.signal);
      }
    }
  }
}

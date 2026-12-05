import { AUDIO_SAMPLE_RATE, type EotTrigger, pcmBytesToInt16 } from "@parley/shared";
import { EndOfTurnGate, type Schedule } from "./end-of-turn";
import type {
  AsrEvents,
  AsrProvider,
  AsrStream,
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

  start(events: AsrEvents): FakeAsrStream {
    const stream = new FakeAsrStream(events, this.options);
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
    };
    // Same gate as the Deepgram provider, but on the audio clock.
    this.gate = new EndOfTurnGate(this.o.eotSilenceMs, this.audioSchedule, (trigger) => {
      this.triggers.push(trigger);
      this.events.onEndOfTurn({ speechEndAudioOffsetMs: this.speechEndForTurn, trigger });
    });
  }

  write(pcm: Uint8Array): void {
    if (this.closed) return;
    const samples = pcmBytesToInt16(pcm);
    const frameMs = (samples.length / AUDIO_SAMPLE_RATE) * 1000;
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

// ---- LLM: scripted replies, word by word ----------------------------------

export const DEFAULT_FAKE_REPLIES = [
  "Thanks for calling Demo Barbershop. This is the test voice. How can I help you today?",
  "Sure, I can note that down. Someone from the shop will confirm the time with you.",
  "You're welcome. Have a great day!",
];

export interface FakeLlmOptions {
  /** Reply for the nth call (0-based). Defaults to cycling DEFAULT_FAKE_REPLIES. */
  reply?: (callIndex: number, request: LlmRequest) => string;
  firstTokenDelayMs?: number;
  tokenDelayMs?: number;
}

export class FakeLlm implements LlmProvider {
  readonly name = "fake";
  readonly model = "fake-llm";
  /** Every request seen, so tests can check signals and history. */
  readonly requests: LlmRequest[] = [];

  constructor(private readonly options: FakeLlmOptions = {}) {}

  async *stream(request: LlmRequest): AsyncIterable<string> {
    const index = this.requests.length;
    this.requests.push(request);
    const text =
      this.options.reply?.(index, request) ??
      DEFAULT_FAKE_REPLIES[index % DEFAULT_FAKE_REPLIES.length] ??
      "";
    await sleep(this.options.firstTokenDelayMs ?? 30, request.signal);
    // Split into word tokens that keep their trailing whitespace.
    for (const token of text.match(/\S+\s*/g) ?? []) {
      if (request.signal.aborted) throw abortError();
      yield token;
      await sleep(this.options.tokenDelayMs ?? 10, request.signal);
    }
  }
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

  start(events: TtsEvents): FakeTtsStream {
    const stream = new FakeTtsStream(events, this.options);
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
    const totalSamples = Math.round((text.length * msPerChar * AUDIO_SAMPLE_RATE) / 1000);
    const chunkSamples = Math.round((chunkMs * AUDIO_SAMPLE_RATE) / 1000);
    const amplitude = this.options.amplitude ?? 1200;

    await sleep(this.options.firstChunkDelayMs ?? 40, this.abort.signal);
    for (let done = 0; done < totalSamples; done += chunkSamples) {
      if (this.cancelled) return;
      const n = Math.min(chunkSamples, totalSamples - done);
      const chunk = new Int16Array(n);
      for (let i = 0; i < n; i++) {
        // 220 Hz sine, continuous across chunks.
        chunk[i] = Math.round(
          amplitude * Math.sin((2 * Math.PI * 220 * this.sampleIndex++) / AUDIO_SAMPLE_RATE),
        );
      }
      this.chunksEmitted += 1;
      this.events.onAudio(new Uint8Array(chunk.buffer));
      if (done + n < totalSamples) {
        await sleep(this.options.chunkIntervalMs ?? chunkMs / 4, this.abort.signal);
      }
    }
  }
}

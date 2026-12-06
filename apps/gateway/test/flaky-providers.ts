import type { AudioFormat } from "@parley/shared";
import { FakeAsr, type FakeAsrOptions, FakeTts, type FakeTtsOptions } from "../src/providers/fake";
import type {
  AsrEvents,
  AsrProvider,
  AsrStream,
  LlmEvent,
  LlmProvider,
  LlmRequest,
  TtsEvents,
  TtsProvider,
  TtsStream,
} from "../src/providers/types";

// Providers that drop or fail on cue (M6 reconnect and failure tests).

/** A fake ASR whose current stream can be dropped, and whose next starts can fail. */
export class FlakyAsr implements AsrProvider {
  readonly name = "flaky";
  readonly inner: FakeAsr;
  starts = 0;
  /** Bytes written into each stream, by start order. */
  readonly written: number[] = [];
  /** The next this-many streams fail right after they start (a failed reconnect). */
  failNextStarts = 0;
  /** The next this-many start() calls throw (the reconnect cannot even open a stream). */
  throwNextStarts = 0;
  private current: { events: AsrEvents; dead: boolean } | null = null;

  constructor(options: FakeAsrOptions = {}) {
    this.inner = new FakeAsr(options);
  }

  start(events: AsrEvents, format: AudioFormat): AsrStream {
    if (this.throwNextStarts > 0) {
      this.throwNextStarts -= 1;
      this.starts += 1;
      throw new Error("asr start threw");
    }
    const index = this.starts++;
    this.written[index] = 0;
    const stream = this.inner.start(events, format);
    const rec = { events, dead: false };
    this.current = rec;
    if (this.failNextStarts > 0) {
      this.failNextStarts -= 1;
      rec.dead = true;
      setTimeout(() => events.onError(new Error("asr connect failed")), 5);
    }
    return {
      write: (pcm) => {
        if (rec.dead) return;
        this.written[index] = (this.written[index] ?? 0) + pcm.byteLength;
        stream.write(pcm);
      },
      close: () => stream.close(),
    };
  }

  /** The socket drops: the stream stops hearing audio and reports an error. */
  drop(): void {
    const rec = this.current;
    if (!rec || rec.dead) return;
    rec.dead = true;
    rec.events.onError(new Error("asr socket closed"));
  }
}

/** A fake TTS whose next streams fail before any audio, or after their first chunk. */
export class FlakyTts implements TtsProvider {
  readonly name = "flaky";
  readonly inner: FakeTts;
  starts = 0;
  /** The next this-many streams fail before producing audio. */
  failBeforeAudio = 0;
  /** The next this-many streams fail right after their first audio chunk. */
  failAfterAudio = 0;

  constructor(options: FakeTtsOptions = {}) {
    this.inner = new FakeTts(options);
  }

  start(events: TtsEvents, format: AudioFormat): TtsStream {
    this.starts += 1;
    const before = this.failBeforeAudio > 0;
    if (before) this.failBeforeAudio -= 1;
    const after = !before && this.failAfterAudio > 0;
    if (after) this.failAfterAudio -= 1;
    let failed = false;
    const fail = () => {
      if (failed) return;
      failed = true;
      stream.cancel();
      events.onError(new Error("tts socket closed"));
    };
    const stream = this.inner.start(
      {
        onAudio: (pcm) => {
          if (failed) return;
          events.onAudio(pcm);
          if (after) fail();
        },
        onDone: () => {
          if (!failed) events.onDone();
        },
        onError: (e) => {
          if (!failed) events.onError(e);
        },
      },
      format,
    );
    return {
      push: (text) => {
        stream.push(text);
        if (before) setTimeout(fail, 5);
      },
      finish: () => stream.finish(),
      cancel: () => stream.cancel(),
    };
  }

  close(): Promise<void> {
    return this.inner.close();
  }
}

/** An LLM that never answers until aborted (a provider that hangs). */
export class HangingLlm implements LlmProvider {
  readonly name = "hanging";
  readonly model = null;
  requests = 0;
  async *stream(request: LlmRequest): AsyncIterable<LlmEvent> {
    this.requests += 1;
    await new Promise<void>((_, reject) => {
      request.signal.addEventListener("abort", () => reject(new Error("aborted")), {
        once: true,
      });
    });
  }
}

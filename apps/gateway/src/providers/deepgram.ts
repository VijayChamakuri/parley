import { AUDIO_CHANNELS, type AudioFormat, audioSampleRate } from "@parley/shared";
import WebSocket from "ws";
import { EndOfTurnGate, wallClock } from "./end-of-turn";
import type { AsrEvents, AsrProvider, AsrStream } from "./types";

// Deepgram live streaming (v1/listen) over a raw WebSocket.
// End of turn (EndOfTurnGate, with a continuation window for incomplete finals):
//   speech_final   a final result with speech_final=true (Deepgram endpointing)
//   silence_timer  no new words for endOfTurnSilenceMs after a final with text
//   utterance_end  Deepgram's UtteranceEnd, the slow fallback
// Barge-in: SpeechStarted (vad_events).

const URL_BASE = "wss://api.deepgram.com/v1/listen";
const KEEPALIVE_MS = 5000;
const CONTINUATION_MS = 1300;

export interface DeepgramOptions {
  apiKey: string;
  model: string;
  /** Silence (ms) before Deepgram marks speech_final. */
  endpointingMs?: number;
  /** Gap (ms) after the last word before UtteranceEnd fires. Deepgram's minimum is 1000. */
  utteranceEndMs?: number;
  /** Gateway-side silence timer after a final segment; 0 disables it. */
  endOfTurnSilenceMs: number;
  /**
   * LOG_ASR_SEGMENTS (ADR 0009): log every Results message with its words
   * and timings. Logs caller words, so it is off by default; local diagnosis only.
   */
  logSegments?: boolean;
  log?: AsrLog;
}

/** The logger calls the ASR stream makes (a Pino logger fits). */
export interface AsrLog {
  info(obj: object, msg: string): void;
  warn(obj: object, msg: string): void;
}

export class DeepgramAsr implements AsrProvider {
  readonly name = "deepgram";

  constructor(private readonly options: DeepgramOptions) {}

  start(events: AsrEvents, format: AudioFormat): AsrStream {
    return new DeepgramStream(events, this.options, format);
  }
}

interface DeepgramWord {
  word?: string;
  punctuated_word?: string;
  start?: number;
  end?: number;
}

interface DeepgramMessage {
  type?: string;
  is_final?: boolean;
  speech_final?: boolean;
  timestamp?: number;
  last_word_end?: number;
  channel?: { alternatives?: { transcript?: string; words?: DeepgramWord[] }[] };
  description?: string;
}

class DeepgramStream implements AsrStream {
  private readonly ws: WebSocket;
  private pending: Uint8Array[] = [];
  private pendingBytes = 0;
  private readonly maxPendingBytes: number;
  private readonly keepAlive: NodeJS.Timeout;
  private readonly gate: EndOfTurnGate;
  private lastWordEndS: number | undefined;
  /** Words of the latest interim result, to check the final against. */
  private lastInterim: DeepgramWord[] = [];
  /** Interim words after the last final's end: they should open the next final. */
  private carried: DeepgramWord[] = [];
  private closed = false;

  constructor(
    private readonly events: AsrEvents,
    private readonly options: DeepgramOptions,
    format: AudioFormat,
  ) {
    this.maxPendingBytes = audioSampleRate(format) * (format === "mulaw8k" ? 1 : 2) * 5;
    this.gate = new EndOfTurnGate(
      options.endOfTurnSilenceMs,
      wallClock,
      (trigger) =>
        this.events.onEndOfTurn({
          speechEndAudioOffsetMs:
            this.lastWordEndS === undefined ? undefined : this.lastWordEndS * 1000,
          trigger,
        }),
      CONTINUATION_MS,
    );
    const params = new URLSearchParams({
      model: options.model,
      encoding: format === "mulaw8k" ? "mulaw" : "linear16",
      sample_rate: String(audioSampleRate(format)),
      channels: String(AUDIO_CHANNELS),
      interim_results: "true",
      endpointing: String(options.endpointingMs ?? 300),
      utterance_end_ms: String(options.utteranceEndMs ?? 1000),
      vad_events: "true",
      smart_format: "true",
    });
    this.ws = new WebSocket(`${URL_BASE}?${params}`, {
      headers: { Authorization: `Token ${options.apiKey}` },
    });
    this.ws.on("open", () => {
      for (const chunk of this.pending) this.ws.send(chunk);
      this.pending = [];
      this.pendingBytes = 0;
    });
    this.ws.on("message", (data) => this.onMessage(data.toString()));
    this.ws.on("error", (error) => {
      if (!this.closed) this.events.onError(new Error(`Deepgram: ${error.message}`));
    });
    this.ws.on("unexpected-response", (_req, res) => {
      this.events.onError(new Error(`Deepgram rejected the connection: HTTP ${res.statusCode}`));
    });
    this.keepAlive = setInterval(() => {
      if (this.ws.readyState === WebSocket.OPEN)
        this.ws.send(JSON.stringify({ type: "KeepAlive" }));
    }, KEEPALIVE_MS);
  }

  write(pcm: Uint8Array): void {
    if (this.closed) return;
    if (this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(pcm);
    } else if (this.ws.readyState === WebSocket.CONNECTING) {
      if (this.pendingBytes + pcm.byteLength > this.maxPendingBytes) return;
      this.pending.push(Uint8Array.from(pcm));
      this.pendingBytes += pcm.byteLength;
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.keepAlive);
    this.gate.close();
    if (this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify({ type: "CloseStream" }));
      this.ws.close();
    } else {
      this.ws.terminate();
    }
  }

  private onMessage(raw: string): void {
    let msg: DeepgramMessage;
    try {
      msg = JSON.parse(raw) as DeepgramMessage;
    } catch {
      return;
    }
    switch (msg.type) {
      case "SpeechStarted":
        this.gate.speechStarted();
        this.events.onSpeechStarted({
          audioOffsetMs: msg.timestamp === undefined ? undefined : msg.timestamp * 1000,
        });
        return;
      case "Results": {
        const alt = msg.channel?.alternatives?.[0];
        const text = alt?.transcript?.trim() ?? "";
        const words = alt?.words ?? [];
        const firstWordS = words[0]?.start;
        const audioStartOffsetMs = firstWordS === undefined ? undefined : firstWordS * 1000;
        if (this.options.logSegments) {
          this.options.log?.info(
            {
              is_final: msg.is_final === true,
              speech_final: msg.speech_final === true,
              transcript: text,
              words: words.map((w) => ({
                word: w.punctuated_word ?? w.word,
                start: w.start,
                end: w.end,
              })),
            },
            "asr segment",
          );
        }
        if (!msg.is_final) {
          this.lastInterim = words;
          if (text) {
            this.gate.partial(text);
            this.events.onPartial({ text, audioStartOffsetMs });
          }
          return;
        }
        this.checkFinalAgainstInterim(words);
        if (text) {
          this.lastWordEndS = alt?.words?.at(-1)?.end ?? this.lastWordEndS;
          this.events.onFinal({ text, audioStartOffsetMs });
          this.gate.final(text);
        }
        if (msg.speech_final) this.gate.speechFinal();
        return;
      }
      case "UtteranceEnd":
        this.lastInterim = [];
        if (msg.last_word_end !== undefined) {
          if (msg.last_word_end < 0 || msg.last_word_end < (this.lastWordEndS ?? 0)) return;
          this.lastWordEndS = msg.last_word_end;
        }
        this.gate.utteranceEnd();
        return;
      case "Error":
        this.events.onError(new Error(`Deepgram: ${msg.description ?? "error"}`));
        return;
    }
  }

  /**
   * ADR 0009: a word Deepgram showed in an interim result but left out of
   * every final is lost to the gateway. Two checks, logging counts only
   * (never words), so a real run can tell ASR drops apart:
   *   - interim words inside the final's span that the final lacks;
   *   - interim words after the final's end that the next final does not
   *     cover: the word fell between two finals.
   */
  private checkFinalAgainstInterim(final: DeepgramWord[]): void {
    const interim = this.lastInterim;
    this.lastInterim = [];
    const from = final[0]?.start;
    const to = final.at(-1)?.end;
    if (from === undefined || to === undefined) return;
    const timed = (w: DeepgramWord): w is DeepgramWord & { start: number; end: number } =>
      w.start !== undefined && w.end !== undefined;

    const between = this.carried.filter((w) => timed(w) && w.end <= from + 0.05).length;
    this.carried = [];
    if (between > 0) {
      this.options.log?.warn({ lostWords: between }, "asr words lost between finals");
    }

    const inSpan = interim.filter(
      (w) => timed(w) && w.start >= from - 0.05 && w.end <= to + 0.05,
    ).length;
    if (inSpan > final.length) {
      this.options.log?.warn(
        { interimWords: inSpan, finalWords: final.length },
        "asr final has fewer words than its interim",
      );
    }
    this.carried = interim.filter((w) => timed(w) && w.end > to + 0.05);
  }
}

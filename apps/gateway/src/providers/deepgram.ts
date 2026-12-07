import { AUDIO_CHANNELS, type AudioFormat, audioSampleRate } from "@parley/shared";
import WebSocket from "ws";
import { DEFAULT_PHONE_CONTINUATION_MS, EndOfTurnGate, wallClock } from "./end-of-turn";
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
/** Timing slack (s) when comparing word times between interim and final results. */
const TIME_SLACK_S = 0.05;
/** The same word within this many seconds counts as already in the final. */
const SAME_WORD_S = 0.5;
/** Most words recovered from an interim into one final; more means something else went wrong. */
export const MAX_RECOVERED_WORDS = 3;

export interface DeepgramOptions {
  /** END_OF_TURN_COMPLETE_MS (ADR 0012): shorter wait after a complete sentence; 0 = off. */
  endOfTurnCompleteMs?: number;
  phoneContinuationMs?: number;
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
  /**
   * ASR_INTERIM_RECOVERY (ADR 0009 amendment): put back words an interim
   * result had between the previous final and the new one when the new
   * final left them out. Default true.
   */
  interimRecovery?: boolean;
  log?: AsrLog;
}

/** The logger calls the ASR stream makes (a Pino logger fits). */
export interface AsrLog {
  debug(obj: object, msg: string): void;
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
  /** End (s) of the previous final's last word; unset at start and after UtteranceEnd. */
  private prevFinalEnd: number | undefined;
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
      (trigger, details) =>
        this.events.onEndOfTurn({
          speechEndAudioOffsetMs:
            this.lastWordEndS === undefined ? undefined : this.lastWordEndS * 1000,
          trigger,
          reason: details.reason,
          waitMs: details.waitMs,
        }),
      CONTINUATION_MS,
      options.endOfTurnCompleteMs ?? 0,
      Date.now,
      options.phoneContinuationMs ?? DEFAULT_PHONE_CONTINUATION_MS,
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
        let text = alt?.transcript?.trim() ?? "";
        let words = alt?.words ?? [];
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
            this.events.onPartial({ text, audioStartOffsetMs: startMs(words) });
          }
          return;
        }
        ({ words, text } = this.reconcileFinal(words, text));
        if (text) {
          this.lastWordEndS = words.at(-1)?.end ?? this.lastWordEndS;
          this.prevFinalEnd = words.at(-1)?.end ?? this.prevFinalEnd;
          this.events.onFinal({ text, audioStartOffsetMs: startMs(words) });
          this.gate.final(text);
        }
        if (msg.speech_final) this.gate.speechFinal();
        return;
      }
      case "UtteranceEnd":
        this.lastInterim = [];
        this.prevFinalEnd = undefined;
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
   * ADR 0009 amendment, 15-pause-time: after a final that ends in a pause
   * ("...Friday at"), the next interim can open with a word ("ten") that the
   * next final then leaves out ("in the morning."). Interim words that start
   * after the previous final's end and before the new final's first word,
   * and that the final does not already have, are put back in front of it:
   * only words from the latest interim, in its order, at most
   * MAX_RECOVERED_WORDS, and only when they align with the final (see
   * alignsWithFinal). Without a previous final in the same utterance (call
   * start, or after UtteranceEnd) nothing is recovered. Counts go to the log, never words (words only at
   * debug with LOG_ASR_SEGMENTS).
   */
  private reconcileFinal(
    words: DeepgramWord[],
    text: string,
  ): { words: DeepgramWord[]; text: string } {
    const interim = this.lastInterim;
    const gap = this.gapWords(interim, words);
    let recovered: DeepgramWord[] = [];
    if (gap.length > 0) {
      if (
        this.options.interimRecovery !== false &&
        gap.length <= MAX_RECOVERED_WORDS &&
        alignsWithFinal(gap, interim, words)
      ) {
        recovered = gap;
      } else {
        this.options.log?.warn({ lostWords: gap.length }, "asr words lost before final");
      }
    }
    if (recovered.length > 0) {
      this.options.log?.info({ count: recovered.length }, "asr recovered words");
      if (this.options.logSegments) {
        this.options.log?.debug(
          { words: recovered.map((w) => ({ word: wordText(w), start: w.start, end: w.end })) },
          "asr recovered words",
        );
      }
      words = [...recovered, ...words];
      text = [...recovered.map(wordText), text].filter(Boolean).join(" ");
    }
    this.checkFinalAgainstInterim(words, interim);
    return { words, text };
  }

  /**
   * Interim words between the previous final and this final's first word
   * that the final lacks. The upper bound is the word's start, not its end:
   * Deepgram re-times words between interim and final, and the "ten" in the
   * real-06 check ended in the interim after the final's first word began.
   */
  private gapWords(interim: DeepgramWord[], final: DeepgramWord[]): DeepgramWord[] {
    const first = final[0]?.start;
    if (first === undefined || this.prevFinalEnd === undefined) return [];
    const from = this.prevFinalEnd - TIME_SLACK_S;
    return interim.filter(
      (w) =>
        timed(w) &&
        w.start >= from &&
        w.start < first - TIME_SLACK_S &&
        !final.some(
          (f) =>
            f.start !== undefined &&
            (Math.abs(f.start - w.start) <= TIME_SLACK_S ||
              (normalized(f) === normalized(w) && Math.abs(f.start - w.start) <= SAME_WORD_S)),
        ),
    );
  }

  /**
   * ADR 0009: a word Deepgram showed in an interim result but left out of
   * every final is lost to the gateway. Two checks, logging counts only
   * (never words), so a real run can tell ASR drops apart:
   *   - interim words inside the final's span that the final lacks, with runs
   *     of digits collapsed on both sides ("three one seven" and "317" are
   *     one token each);
   *   - interim words after the final's end that the next final does not
   *     cover: the word fell between two finals.
   * The window before the final's first word is handled by reconcileFinal.
   */
  private checkFinalAgainstInterim(final: DeepgramWord[], interim: DeepgramWord[]): void {
    this.lastInterim = [];
    const from = final[0]?.start;
    const to = final.at(-1)?.end;
    if (from === undefined || to === undefined) return;

    const between = this.carried.filter(
      (w) =>
        timed(w) &&
        w.end <= from + TIME_SLACK_S &&
        !final.some(
          (f) =>
            f.start !== undefined &&
            normalized(f) === normalized(w) &&
            Math.abs(f.start - w.start) <= SAME_WORD_S,
        ),
    ).length;
    this.carried = [];
    if (between > 0) {
      this.options.log?.warn({ lostWords: between }, "asr words lost between finals");
    }

    const inSpan = interim.filter(
      (w) => timed(w) && w.start >= from - TIME_SLACK_S && w.end <= to + TIME_SLACK_S,
    );
    const interimWords = collapsedCount(inSpan);
    const finalWords = collapsedCount(final);
    if (interimWords > finalWords) {
      this.options.log?.warn(
        { interimWords, finalWords },
        "asr final has fewer words than its interim",
      );
    }
    this.carried = interim.filter((w) => timed(w) && w.end > to + TIME_SLACK_S);
  }
}

/**
 * Whether gap words line up with the final: they form one contiguous run in
 * the interim, and the interim word right after that run is the final's first
 * word. A corrected and re-timed word (interim "for", final "four") fails
 * this, so it is not put back as a duplicate.
 */
function alignsWithFinal(
  gap: DeepgramWord[],
  interim: DeepgramWord[],
  final: DeepgramWord[],
): boolean {
  const first = interim.indexOf(gap[0] as DeepgramWord);
  if (first < 0 || gap.some((w, i) => interim[first + i] !== w)) return false;
  const next = interim[first + gap.length];
  const finalFirst = final[0];
  return (
    next !== undefined && finalFirst !== undefined && normalized(next) === normalized(finalFirst)
  );
}

type TimedWord = DeepgramWord & { start: number; end: number };

function timed(w: DeepgramWord): w is TimedWord {
  return w.start !== undefined && w.end !== undefined;
}

function startMs(words: DeepgramWord[]): number | undefined {
  const first = words[0]?.start;
  return first === undefined ? undefined : first * 1000;
}

function wordText(w: DeepgramWord): string {
  return w.punctuated_word ?? w.word ?? "";
}

/** Lowercase letters and digits only, so "ten," and "Ten" compare equal. */
function normalized(w: DeepgramWord): string {
  return (w.word ?? w.punctuated_word ?? "").toLowerCase().replace(/[^a-z0-9']/g, "");
}

const DIGIT_WORDS = new Set([
  "zero",
  "oh",
  "one",
  "two",
  "three",
  "four",
  "five",
  "six",
  "seven",
  "eight",
  "nine",
]);

/** Whether a word is a spelled digit or a numeral (smart_format merges these). */
function isDigitish(w: DeepgramWord): boolean {
  const t = normalized(w);
  return DIGIT_WORDS.has(t) || /^\d+$/.test(t);
}

/** Word count with each run of spelled digits and numerals counted as one token. */
function collapsedCount(words: DeepgramWord[]): number {
  let count = 0;
  let inRun = false;
  for (const w of words) {
    const digit = isDigitish(w);
    if (!digit || !inRun) count += 1;
    inRun = digit;
  }
  return count;
}

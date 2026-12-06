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
}

export class DeepgramAsr implements AsrProvider {
  readonly name = "deepgram";

  constructor(private readonly options: DeepgramOptions) {}

  start(events: AsrEvents, format: AudioFormat): AsrStream {
    return new DeepgramStream(events, this.options, format);
  }
}

interface DeepgramWord {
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
  private closed = false;

  constructor(
    private readonly events: AsrEvents,
    options: DeepgramOptions,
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
      endpointing: String(options.endpointingMs ?? 500),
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
        const firstWordS = alt?.words?.[0]?.start;
        const audioStartOffsetMs = firstWordS === undefined ? undefined : firstWordS * 1000;
        if (!msg.is_final) {
          if (text) {
            this.gate.partial(text);
            this.events.onPartial({ text, audioStartOffsetMs });
          }
          return;
        }
        if (text) {
          this.lastWordEndS = alt?.words?.at(-1)?.end ?? this.lastWordEndS;
          this.events.onFinal({ text, audioStartOffsetMs });
          this.gate.final(text);
        }
        if (msg.speech_final) this.gate.speechFinal();
        return;
      }
      case "UtteranceEnd":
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
}

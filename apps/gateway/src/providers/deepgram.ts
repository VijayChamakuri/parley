import { AUDIO_CHANNELS, AUDIO_SAMPLE_RATE } from "@parley/shared";
import WebSocket from "ws";
import type { AsrEvents, AsrProvider, AsrStream } from "./types";

// Deepgram live streaming (v1/listen) over a raw WebSocket.
// End of turn: a final result with speech_final=true (endpointing), or an
// UtteranceEnd event as the fallback. Barge-in: SpeechStarted (vad_events).

const URL_BASE = "wss://api.deepgram.com/v1/listen";
const KEEPALIVE_MS = 5000;
/** Audio buffered while the socket is still connecting: 5 s of 16 kHz s16le. */
const MAX_PENDING_BYTES = AUDIO_SAMPLE_RATE * 2 * 5;

export interface DeepgramOptions {
  apiKey: string;
  model: string;
  /** Silence (ms) before Deepgram marks speech_final. */
  endpointingMs?: number;
  /** Gap (ms) after the last word before UtteranceEnd fires. Deepgram's minimum is 1000. */
  utteranceEndMs?: number;
}

export class DeepgramAsr implements AsrProvider {
  readonly name = "deepgram";

  constructor(private readonly options: DeepgramOptions) {}

  start(events: AsrEvents): AsrStream {
    return new DeepgramStream(events, this.options);
  }
}

interface DeepgramWord {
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
  private readonly keepAlive: NodeJS.Timeout;
  /** True after a final segment that has not been closed by an end of turn yet. */
  private turnOpen = false;
  private lastWordEndS: number | undefined;
  private closed = false;

  constructor(
    private readonly events: AsrEvents,
    options: DeepgramOptions,
  ) {
    const params = new URLSearchParams({
      model: options.model,
      encoding: "linear16",
      sample_rate: String(AUDIO_SAMPLE_RATE),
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
      if (this.pendingBytes + pcm.byteLength > MAX_PENDING_BYTES) return;
      this.pending.push(Uint8Array.from(pcm));
      this.pendingBytes += pcm.byteLength;
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.keepAlive);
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
        this.events.onSpeechStarted({
          audioOffsetMs: msg.timestamp === undefined ? undefined : msg.timestamp * 1000,
        });
        return;
      case "Results": {
        const alt = msg.channel?.alternatives?.[0];
        const text = alt?.transcript?.trim() ?? "";
        if (!msg.is_final) {
          if (text) this.events.onPartial(text);
          return;
        }
        if (text) {
          this.turnOpen = true;
          this.lastWordEndS = alt?.words?.at(-1)?.end ?? this.lastWordEndS;
          this.events.onFinal(text);
        }
        if (msg.speech_final) this.endTurn();
        return;
      }
      case "UtteranceEnd":
        if (msg.last_word_end !== undefined && msg.last_word_end >= 0) {
          this.lastWordEndS = msg.last_word_end;
        }
        this.endTurn();
        return;
      case "Error":
        this.events.onError(new Error(`Deepgram: ${msg.description ?? "error"}`));
        return;
    }
  }

  private endTurn(): void {
    if (!this.turnOpen) return;
    this.turnOpen = false;
    this.events.onEndOfTurn({
      speechEndAudioOffsetMs:
        this.lastWordEndS === undefined ? undefined : this.lastWordEndS * 1000,
    });
  }
}

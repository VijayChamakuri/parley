import { type AudioFormat, audioSampleRate } from "@parley/shared";
import WebSocket from "ws";
import type { TtsEvents, TtsProvider, TtsStream } from "./types";

// Deepgram Aura streaming text-to-speech over its WebSocket API (ADR 0007).
//
// Protocol (Deepgram docs): client messages Speak {text}, Flush, Clear, Close;
// the server sends audio as binary frames plus Metadata, Flushed, Cleared and
// Warning JSON messages. Audio frames carry no turn id, so this provider runs
// one turn at a time on one socket per call:
//
//   - The turn that sends first owns the socket; its audio goes to it.
//     Another turn's messages wait until the owner ends.
//   - finish() sends Flush; the owner ends on the matching Flushed.
//   - cancel() sends Clear. Audio is dropped until Cleared, and no message
//     from a later turn is sent before Cleared, so a cancelled turn's late
//     audio can never play into the next turn.
//   - Responses are matched in send order (Flush and Clear entries in a FIFO).
//     A Flushed for a cancelled turn is consumed without ending anyone else.
//
// Connection behavior matches Cartesia: warmUp() opens the socket at call
// start, a send with no open socket reconnects, events from a replaced socket
// are ignored, a lost socket fails only the turns in flight on it, and close()
// at call end never reconnects.

const URL = "wss://api.deepgram.com/v1/speak";

export interface DeepgramTtsOptions {
  apiKey: string;
  /** Aura voice model, for example aura-2-thalia-en. */
  model: string;
  /**
   * TTS_KEEP_WARM (ADR 0012): reconnect as soon as the socket closes, so the
   * next turn finds it open, with backoff if it keeps failing to open.
   * Off: reconnect on the next send, as before.
   */
  keepWarm?: boolean;
}

/** Backoff between keep-warm reconnects that never opened: 0, then 250 ms doubling to 5 s. */
export function keepWarmDelay(failures: number): number {
  return failures === 0 ? 0 : Math.min(5000, 250 * 2 ** (failures - 1));
}

interface ServerMessage {
  type?: string;
  description?: string;
  code?: string;
}

interface Pending {
  stream: DeepgramStream;
  json: string;
  kind: "speak" | "flush";
}

/** A sent Flush or Clear waiting for its Flushed or Cleared. */
type Expected = { kind: "flush"; stream: DeepgramStream } | { kind: "clear" };

export class DeepgramTts implements TtsProvider {
  readonly name = "deepgram-aura";
  readonly model: string;
  private ws: WebSocket | null = null;
  private format: AudioFormat | null = null;
  private closed = false;
  /** Messages not yet sent: socket not open, a Clear outstanding, or another turn owns the socket. */
  private pending: Pending[] = [];
  /** The turn whose audio the socket is producing. */
  private owner: DeepgramStream | null = null;
  /** Outstanding Flush/Clear acknowledgements, in send order. */
  private expected: Expected[] = [];
  /** Turns that sent on (or queued for) the current socket. */
  private inFlight = new Set<DeepgramStream>();
  private reconnectTimer: NodeJS.Timeout | null = null;
  /** Keep-warm sockets in a row that closed without ever opening. */
  private failedOpens = 0;
  private opened = false;

  constructor(private readonly options: DeepgramTtsOptions) {
    this.model = options.model;
  }

  warmUp(format: AudioFormat): void {
    this.format = format;
    if (!this.ws && !this.closed) this.connect();
  }

  start(events: TtsEvents, format: AudioFormat): TtsStream {
    return new DeepgramStream(events, this, format);
  }

  async close(): Promise<void> {
    this.closed = true;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    for (const stream of [...this.inFlight]) stream.cancel();
    this.pending = [];
    this.expected = [];
    this.inFlight.clear();
    this.owner = null;
    // Detach first so this socket's close event is ignored.
    const ws = this.ws;
    this.ws = null;
    if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: "Close" }));
    ws?.close();
  }

  /** @internal */
  send(stream: DeepgramStream, kind: Pending["kind"], text?: string): void {
    if (this.closed) return;
    if (this.format !== stream.format) {
      // Encoding is fixed per socket; a different format needs a new one.
      this.format = stream.format;
      if (this.ws) this.lost(this.ws, new Error("Deepgram TTS format changed"));
    }
    if (this.ws && this.ws.readyState >= WebSocket.CLOSING) {
      // The old socket is going away but its close event has not arrived yet.
      // Fail its turns now so none is left neither finished nor failed.
      this.lost(this.ws, new Error("Deepgram TTS connection closed"));
      if (stream.isCancelled) return;
    }
    if (!this.ws) this.connect();
    this.inFlight.add(stream);
    const json = JSON.stringify(kind === "speak" ? { type: "Speak", text } : { type: "Flush" });
    this.pending.push({ stream, json, kind });
    this.pump();
  }

  /** @internal */
  cancel(stream: DeepgramStream): void {
    this.pending = this.pending.filter((p) => p.stream !== stream);
    this.inFlight.delete(stream);
    if (this.owner === stream) this.clearOwner();
    this.pump();
  }

  /**
   * Stop the owner's synthesis: text it already sent may still produce audio,
   * so send Clear and drop audio (and hold other turns) until Cleared.
   */
  private clearOwner(): void {
    this.owner = null;
    if (this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify({ type: "Clear" }));
      this.expected.push({ kind: "clear" });
    }
  }

  private get clearing(): boolean {
    return this.expected.some((e) => e.kind === "clear");
  }

  /** Send queued messages the current owner may send. */
  private pump(): void {
    const ws = this.ws;
    if (ws?.readyState !== WebSocket.OPEN || this.clearing) return;
    while (this.pending.length > 0) {
      const next = this.pending[0] as Pending;
      if (this.owner && this.owner !== next.stream) return;
      this.owner = next.stream;
      this.pending.shift();
      ws.send(next.json);
      if (next.kind === "flush") this.expected.push({ kind: "flush", stream: next.stream });
    }
  }

  private connect(): void {
    const format = this.format ?? "pcm16k";
    const params = new URLSearchParams({
      model: this.model,
      encoding: format === "mulaw8k" ? "mulaw" : "linear16",
      sample_rate: String(audioSampleRate(format)),
    });
    const ws = new WebSocket(`${URL}?${params}`, {
      handshakeTimeout: 5000,
      headers: { Authorization: `Token ${this.options.apiKey}` },
    });
    this.ws = ws;
    this.inFlight = new Set();
    this.owner = null;
    this.expected = [];
    this.opened = false;
    // Every handler checks it still belongs to the current socket.
    ws.on("open", () => {
      if (this.ws !== ws) return;
      this.opened = true;
      this.failedOpens = 0;
      this.pump();
    });
    ws.on("message", (data, isBinary) => {
      if (this.ws !== ws) return;
      if (isBinary) this.onAudio(data as Buffer);
      else this.onMessage(data.toString());
    });
    ws.on("error", (error) => this.lost(ws, new Error(`Deepgram TTS: ${error.message}`)));
    ws.on("close", () => this.lost(ws, new Error("Deepgram TTS connection closed")));
  }

  private onAudio(pcm: Uint8Array): void {
    if (this.clearing || !this.owner) return;
    this.owner.audio(pcm);
  }

  private onMessage(raw: string): void {
    let msg: ServerMessage;
    try {
      msg = JSON.parse(raw) as ServerMessage;
    } catch {
      return;
    }
    if (msg.type === "Flushed") {
      const head = this.expected[0];
      if (head?.kind !== "flush") return;
      this.expected.shift();
      const stream = head.stream;
      this.inFlight.delete(stream);
      if (this.owner === stream) {
        this.owner = null;
        stream.done();
      }
      this.pump();
    } else if (msg.type === "Cleared") {
      // Everything before the first Clear belongs to cancelled turns.
      const at = this.expected.findIndex((e) => e.kind === "clear");
      if (at === -1) return;
      for (const e of this.expected.slice(0, at)) {
        if (e.kind === "flush") this.inFlight.delete(e.stream);
      }
      this.expected = this.expected.slice(at + 1);
      this.pump();
    } else if (msg.type === "Warning") {
      // A refused Flush (Deepgram allows 20 per minute) would leave the owner
      // waiting forever. Its Flushed will not come, so drop that entry, clear
      // its audio like a cancel, and fail it. The warning code is not
      // documented, so match on the text.
      const owner = this.owner;
      if (owner && /flush/i.test(`${msg.code ?? ""} ${msg.description ?? ""}`)) {
        this.expected = this.expected.filter((e) => e.kind !== "flush" || e.stream !== owner);
        this.pending = this.pending.filter((p) => p.stream !== owner);
        this.inFlight.delete(owner);
        this.clearOwner();
        owner.fail(new Error(`Deepgram TTS warning: ${msg.description ?? msg.code ?? "unknown"}`));
        this.pump();
      }
    }
  }

  /** The current socket closed or failed: fail its turns; the next send reconnects. */
  private lost(ws: WebSocket, error: Error): void {
    if (this.ws !== ws) return;
    this.ws = null;
    this.pending = [];
    this.expected = [];
    this.owner = null;
    const failed = [...this.inFlight];
    this.inFlight = new Set();
    for (const stream of failed) stream.fail(error);
    if (ws.readyState === WebSocket.CONNECTING || ws.readyState === WebSocket.OPEN) ws.close();
    if (this.options.keepWarm && !this.closed) {
      if (!this.opened) this.failedOpens += 1;
      this.scheduleReconnect();
    }
  }

  /** Keep warm: open a new socket now (or after backoff) instead of on the next send. */
  private scheduleReconnect(): void {
    if (this.reconnectTimer) return;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.ws && !this.closed) this.connect();
    }, keepWarmDelay(this.failedOpens));
  }
}

class DeepgramStream implements TtsStream {
  private sentAny = false;
  private finished = false;
  private cancelled = false;

  constructor(
    private readonly events: TtsEvents,
    private readonly owner: DeepgramTts,
    readonly format: AudioFormat,
  ) {}

  get isCancelled(): boolean {
    return this.cancelled;
  }

  push(text: string): void {
    if (this.cancelled || this.finished || !text.trim()) return;
    this.sentAny = true;
    this.owner.send(this, "speak", `${text} `);
  }

  finish(): void {
    if (this.cancelled || this.finished) return;
    this.finished = true;
    if (!this.sentAny) {
      this.done();
      return;
    }
    this.owner.send(this, "flush");
  }

  cancel(): void {
    if (this.cancelled) return;
    this.cancelled = true;
    this.owner.cancel(this);
  }

  /** @internal */
  audio(pcm: Uint8Array): void {
    if (!this.cancelled) this.events.onAudio(pcm);
  }

  /** @internal */
  done(): void {
    if (this.cancelled) return;
    this.cancelled = true;
    this.events.onDone();
  }

  /** @internal */
  fail(error: Error): void {
    if (this.cancelled) return;
    this.cancelled = true;
    this.events.onError(error);
  }
}

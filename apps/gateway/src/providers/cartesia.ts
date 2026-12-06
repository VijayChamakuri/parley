import { randomUUID } from "node:crypto";
import { type AudioFormat, audioSampleRate } from "@parley/shared";
import WebSocket from "ws";
import type { TtsEvents, TtsProvider, TtsStream } from "./types";

// Cartesia streaming TTS over its WebSocket API. One socket per call, opened
// at call start; one context per agent turn. Each sentence is sent as a continuation
// on the turn's context; cancel() sends {context_id, cancel: true}.

const URL = "wss://api.cartesia.ai/tts/websocket";
export const CARTESIA_VERSION = "2026-08-14";

export interface CartesiaOptions {
  apiKey: string;
  voiceId: string;
  model: string;
}

interface CartesiaMessage {
  type?: string;
  context_id?: string;
  data?: string;
  done?: boolean;
  message?: string;
  title?: string;
}

export class CartesiaTts implements TtsProvider {
  readonly name = "cartesia";
  private ws: WebSocket | null = null;
  private outbox: { contextId: string; json: string }[] = [];
  private readonly contexts = new Map<string, CartesiaStream>();

  constructor(private readonly options: CartesiaOptions) {}

  warmUp(): void {
    if (!this.ws) this.connect();
  }

  start(events: TtsEvents, format: AudioFormat): TtsStream {
    const stream = new CartesiaStream(randomUUID(), events, this, this.options, format);
    this.contexts.set(stream.contextId, stream);
    return stream;
  }

  async close(): Promise<void> {
    for (const ctx of this.contexts.values()) ctx.cancel();
    this.contexts.clear();
    this.outbox = [];
    this.ws?.close();
    this.ws = null;
  }

  /** @internal */
  send(message: { context_id: string }): void {
    const json = JSON.stringify(message);
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(json);
    else if (this.ws?.readyState === WebSocket.CONNECTING) {
      this.outbox.push({ contextId: message.context_id, json });
    } else {
      throw new Error("Cartesia connection is unavailable");
    }
  }

  /** @internal */
  cancel(contextId: string): void {
    const queued = this.outbox.some((msg) => msg.contextId === contextId);
    this.outbox = this.outbox.filter((msg) => msg.contextId !== contextId);
    if (!queued && this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify({ context_id: contextId, cancel: true }));
    }
  }

  /** @internal */
  forget(contextId: string): void {
    this.contexts.delete(contextId);
  }

  private connect(): void {
    const ws = new WebSocket(`${URL}?cartesia_version=${CARTESIA_VERSION}`, {
      handshakeTimeout: 5000,
      headers: { "X-API-Key": this.options.apiKey, "Cartesia-Version": CARTESIA_VERSION },
    });
    ws.on("open", () => {
      for (const { json } of this.outbox) ws.send(json);
      this.outbox = [];
    });
    ws.on("message", (data) => this.onMessage(data.toString()));
    ws.on("error", (error) => this.failAll(new Error(`Cartesia: ${error.message}`)));
    ws.on("close", () => this.failAll(new Error("Cartesia connection closed")));
    this.ws = ws;
  }

  private onMessage(raw: string): void {
    let msg: CartesiaMessage;
    try {
      msg = JSON.parse(raw) as CartesiaMessage;
    } catch {
      return;
    }
    const ctx = msg.context_id ? this.contexts.get(msg.context_id) : undefined;
    if (!ctx) return;
    if (msg.type === "chunk" && msg.data) {
      ctx.audio(Buffer.from(msg.data, "base64"));
    } else if (msg.type === "error") {
      ctx.fail(new Error(`Cartesia: ${msg.title ?? msg.message ?? "error"}`));
    }
    if (msg.done || msg.type === "done") ctx.done();
  }

  private failAll(error: Error): void {
    this.outbox = [];
    for (const ctx of this.contexts.values()) ctx.fail(error);
  }
}

class CartesiaStream implements TtsStream {
  private sentAny = false;
  private finished = false;
  private cancelled = false;

  constructor(
    readonly contextId: string,
    private readonly events: TtsEvents,
    private readonly owner: CartesiaTts,
    private readonly options: CartesiaOptions,
    private readonly format: AudioFormat,
  ) {}

  push(text: string): void {
    if (this.cancelled || this.finished || !text.trim()) return;
    this.sentAny = true;
    this.owner.send(this.request(`${text} `, true));
  }

  finish(): void {
    if (this.cancelled || this.finished) return;
    this.finished = true;
    if (!this.sentAny) {
      this.done();
      return;
    }
    // An empty transcript with continue=false closes the context.
    this.owner.send(this.request("", false));
  }

  cancel(): void {
    if (this.cancelled) return;
    this.cancelled = true;
    if (this.sentAny) this.owner.cancel(this.contextId);
    this.owner.forget(this.contextId);
  }

  /** @internal */
  audio(pcm: Uint8Array): void {
    if (!this.cancelled) this.events.onAudio(pcm);
  }

  /** @internal */
  done(): void {
    if (this.cancelled) return;
    this.owner.forget(this.contextId);
    this.events.onDone();
  }

  /** @internal */
  fail(error: Error): void {
    if (this.cancelled) return;
    this.cancelled = true;
    this.owner.forget(this.contextId);
    this.events.onError(error);
  }

  private request(transcript: string, more: boolean) {
    return {
      model_id: this.options.model,
      transcript,
      voice: { id: this.options.voiceId },
      language: "en",
      context_id: this.contextId,
      output_format: {
        container: "raw",
        encoding: this.format === "mulaw8k" ? "pcm_mulaw" : "pcm_s16le",
        sample_rate: audioSampleRate(this.format),
      },
      // Parley sends complete clauses or sentences, so synthesize on receipt.
      max_buffer_delay_ms: 0,
      continue: more,
    };
  }
}

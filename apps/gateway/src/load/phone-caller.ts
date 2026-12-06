import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { setTimeout as sleep } from "node:timers/promises";
import {
  MULAW_FRAME_BYTES,
  MULAW_SAMPLE_RATE,
  MULAW_SILENCE,
  TWILIO_MEDIA_PATH,
  type TwilioOutgoing,
  twilioOutgoingSchema,
} from "@parley/shared";
import WebSocket from "ws";
import { encodeMulaw } from "../audio/mulaw";
import { createStreamToken } from "../telephony/stream-token";

// A synthetic phone caller over the Twilio Media Streams protocol (M6): the
// load test and the drain tests use it against a local gateway. It sends
// 20 ms mu-law frames in real time, and acknowledges each playback mark when
// the agent audio queued before it would have finished playing, as Twilio does.

const FRAME_MS = 20;

export interface PhoneCallerOptions {
  /** Gateway origin, for example http://127.0.0.1:18789. */
  baseUrl: string;
  /** TWILIO_STREAM_TOKEN_SECRET shared with the gateway. */
  secret: string;
  /** Simulator mode: an isolated tenant per call (local gateways only). */
  simulation?: { mode: "fake"; scenario?: string };
  calendarDate?: string;
  callerPhone?: string;
}

export class PhoneCaller {
  readonly callSid = `CA${randomBytes(16).toString("hex")}`;
  readonly streamSid = `MZ${randomBytes(16).toString("hex")}`;
  readonly accountSid = `AC${randomBytes(16).toString("hex")}`;
  readonly events: TwilioOutgoing[] = [];
  readonly marks: string[] = [];
  closeCode: number | null = null;
  readonly closed: Promise<number>;
  private sequence = 0;
  private chunk = 0;
  private nextFrameAt = performance.now();
  private playbackEnd = 0;
  private readonly pendingMarks = new Map<string, NodeJS.Timeout>();

  private constructor(private readonly ws: WebSocket) {
    this.closed = new Promise((resolve) =>
      ws.once("close", (code) => {
        this.closeCode = code;
        for (const timer of this.pendingMarks.values()) clearTimeout(timer);
        resolve(code);
      }),
    );
    ws.on("message", (raw) => {
      const parsed = twilioOutgoingSchema.safeParse(JSON.parse(raw.toString()));
      if (!parsed.success) return;
      const event = parsed.data;
      this.events.push(event);
      if (event.event === "media") {
        const start = Math.max(Date.now(), this.playbackEnd);
        this.playbackEnd = start + FRAME_MS;
      } else if (event.event === "mark") {
        const name = event.mark.name;
        const delay = Math.max(0, this.playbackEnd - Date.now());
        this.pendingMarks.set(
          name,
          setTimeout(() => {
            this.pendingMarks.delete(name);
            this.marks.push(name);
            this.send("mark", { mark: { name } });
          }, delay),
        );
      } else if (event.event === "clear") {
        this.playbackEnd = 0;
        for (const [name, timer] of this.pendingMarks) {
          clearTimeout(timer);
          this.pendingMarks.delete(name);
          this.marks.push(name);
          this.send("mark", { mark: { name } });
        }
      }
    });
  }

  static async connect(options: PhoneCallerOptions): Promise<PhoneCaller> {
    const url = new URL(TWILIO_MEDIA_PATH, options.baseUrl);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    const ws = new WebSocket(url);
    await once(ws, "open");
    const caller = new PhoneCaller(ws);
    const callerPhone = options.callerPhone ?? "+13175550100";
    caller.send("connected", { protocol: "Call", version: "1.0.0" });
    caller.send("start", {
      start: {
        streamSid: caller.streamSid,
        accountSid: caller.accountSid,
        callSid: caller.callSid,
        tracks: ["inbound"],
        mediaFormat: { encoding: "audio/x-mulaw", sampleRate: MULAW_SAMPLE_RATE, channels: 1 },
        customParameters: {
          callSid: caller.callSid,
          callerPhone,
          token: createStreamToken(caller.callSid, callerPhone, options.secret),
          ...(options.simulation
            ? {
                simMode: options.simulation.mode,
                ...(options.simulation.scenario ? { scenario: options.simulation.scenario } : {}),
              }
            : {}),
          ...(options.calendarDate ? { calendarDate: options.calendarDate } : {}),
        },
      },
    });
    return caller;
  }

  get open(): boolean {
    return this.ws.readyState === WebSocket.OPEN;
  }

  /** Agent media frames received so far. */
  get mediaFrames(): number {
    return this.events.filter((e) => e.event === "media").length;
  }

  /** Send frames in real time: `speechMs` of loud audio, then `silenceMs` of silence. */
  async speak(speechMs = 600, silenceMs = 700): Promise<void> {
    const loud = Buffer.from(encodeMulaw(new Int16Array(MULAW_FRAME_BYTES).fill(4000)));
    for (let t = 0; t < speechMs && this.open; t += FRAME_MS) await this.frame(loud);
    await this.silence(silenceMs);
  }

  async silence(ms: number): Promise<void> {
    const quiet = Buffer.alloc(MULAW_FRAME_BYTES, MULAW_SILENCE);
    for (let t = 0; t < ms && this.open; t += FRAME_MS) await this.frame(quiet);
  }

  /** Keep sending silence until `done` holds, the call closes, or the timeout passes. */
  async silenceUntil(done: () => boolean, timeoutMs: number): Promise<boolean> {
    const deadline = performance.now() + timeoutMs;
    while (!done() && this.open && performance.now() < deadline) await this.silence(FRAME_MS);
    return done();
  }

  hasMark(predicate: (name: string) => boolean): boolean {
    return this.marks.some(predicate);
  }

  /** The caller hangs up: a stop event, then the stream closes. */
  async hangUp(timeoutMs = 10_000): Promise<number> {
    if (this.open)
      this.send("stop", { stop: { accountSid: this.accountSid, callSid: this.callSid } });
    return Promise.race([
      this.closed,
      sleep(timeoutMs).then(() => {
        this.ws.terminate();
        return -1;
      }),
    ]);
  }

  terminate(): void {
    this.ws.terminate();
  }

  private async frame(payload: Buffer): Promise<void> {
    const delay = this.nextFrameAt - performance.now();
    if (delay > 0) await sleep(delay);
    this.send("media", {
      media: {
        track: "inbound",
        chunk: String(++this.chunk),
        timestamp: String((this.chunk - 1) * FRAME_MS),
        payload: payload.toString("base64"),
      },
    });
    this.nextFrameAt = Math.max(this.nextFrameAt + FRAME_MS, performance.now());
  }

  private send(event: string, body: object): void {
    if (!this.open) return;
    this.ws.send(
      JSON.stringify({
        event,
        streamSid: this.streamSid,
        sequenceNumber: String(++this.sequence),
        ...body,
      }),
    );
  }
}

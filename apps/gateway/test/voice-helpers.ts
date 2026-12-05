import {
  CLIENT_FRAME_SAMPLES,
  type ServerMessage,
  type TurnTimingsMessage,
  wsMessageSchema,
} from "@parley/shared";
import { CallSession, type CallSessionOptions } from "../src/call-session";
import { createLogger } from "../src/logger";
import type { OutboundOptions, Transport } from "../src/outbound";
import {
  FakeAsr,
  type FakeAsrOptions,
  FakeLlm,
  type FakeLlmOptions,
  FakeTts,
  type FakeTtsOptions,
} from "../src/providers/fake";
import { MemoryTurnStore } from "../src/turn-store";

export const TENANT = "00000000-0000-4000-8000-000000000001";

/** Records everything sent, in order. bufferedAmount is settable to simulate a slow client. */
export class FakeTransport implements Transport {
  readonly log: ({ kind: "json"; message: ServerMessage } | { kind: "audio"; bytes: number })[] =
    [];
  buffered = 0;
  open = true;

  send(data: string | Uint8Array): void {
    if (typeof data === "string") {
      this.log.push({
        kind: "json",
        message: wsMessageSchema.parse(JSON.parse(data)) as ServerMessage,
      });
    } else {
      this.log.push({ kind: "audio", bytes: data.byteLength });
    }
  }
  bufferedAmount(): number {
    return this.buffered;
  }
  isOpen(): boolean {
    return this.open;
  }

  messages<T extends ServerMessage["type"]>(type: T): Extract<ServerMessage, { type: T }>[] {
    return this.log.flatMap((e) =>
      e.kind === "json" && e.message.type === type
        ? [e.message as Extract<ServerMessage, { type: T }>]
        : [],
    );
  }
  states(): string[] {
    return this.messages("state").map((m) => m.state);
  }
  audioFrames(): number {
    return this.log.filter((e) => e.kind === "audio").length;
  }
  timings(): TurnTimingsMessage[] {
    return this.messages("turn.timings");
  }
}

export interface Rig {
  session: CallSession;
  transport: FakeTransport;
  store: MemoryTurnStore;
  asr: FakeAsr;
  llm: FakeLlm;
  tts: FakeTts;
}

export async function makeRig(
  opts: {
    asr?: FakeAsrOptions;
    llm?: FakeLlmOptions;
    tts?: FakeTtsOptions;
    outbound?: OutboundOptions;
    session?: Partial<CallSessionOptions>;
  } = {},
): Promise<Rig> {
  const transport = new FakeTransport();
  const store = new MemoryTurnStore();
  const asr = new FakeAsr(opts.asr);
  const llm = new FakeLlm(opts.llm);
  // Short fake voice (5 ms per character) so turns finish quickly.
  const tts = new FakeTts({ msPerChar: 5, ...opts.tts });
  const session = new CallSession({
    tenantId: TENANT,
    providers: { mode: "fake", asr, llm, tts },
    store,
    transport,
    log: createLogger("silent"),
    outbound: opts.outbound,
    playbackTailMs: 0,
    ...opts.session,
  });
  await session.start();
  return { session, transport, store, asr, llm, tts };
}

export function frame(amplitude: number): Uint8Array {
  const samples = new Int16Array(CLIENT_FRAME_SAMPLES);
  for (let i = 0; i < samples.length; i++) samples[i] = i % 2 === 0 ? amplitude : -amplitude;
  return new Uint8Array(samples.buffer);
}

/** Feed `ms` of loud audio (the fake ASR hears speech). */
export function speak(session: CallSession, ms: number): void {
  for (let t = 0; t < ms; t += 20) session.handleAudio(frame(4000));
}

/** Feed `ms` of silence. */
export function silence(session: CallSession, ms: number): void {
  for (let t = 0; t < ms; t += 20) session.handleAudio(frame(0));
}

/** One caller utterance followed by enough silence to end the turn. */
export function callerTurn(session: CallSession, speechMs = 400): void {
  speak(session, speechMs);
  silence(session, 600);
}

export async function waitFor(
  condition: () => boolean,
  { timeoutMs = 3000, label = "condition" } = {},
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

export const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

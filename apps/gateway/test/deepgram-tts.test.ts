import { beforeEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../src/config";
import { CartesiaTts } from "../src/providers/cartesia";
import { DeepgramTts } from "../src/providers/deepgram-tts";
import { createTts } from "../src/providers/router";

// No network: `ws` is replaced by a fake socket the tests drive by hand.

type Sent = { type: string; text?: string };
interface TestSocket {
  url: string;
  headers: Record<string, string>;
  sent: Sent[];
  readyState: number;
  open(): void;
  close(): void;
  closing(): void;
  audio(bytes: number[]): void;
  server(message: object): void;
  emit(event: string, ...args: unknown[]): boolean;
}
const { sockets } = vi.hoisted(() => ({ sockets: [] as TestSocket[] }));

vi.mock("ws", async () => {
  const { EventEmitter } = await import("node:events");
  class FakeSocket extends EventEmitter {
    static readonly CONNECTING = 0;
    static readonly OPEN = 1;
    static readonly CLOSING = 2;
    static readonly CLOSED = 3;
    readyState = FakeSocket.CONNECTING;
    sent: Sent[] = [];
    headers: Record<string, string>;

    constructor(
      readonly url: string,
      options: { headers: Record<string, string> },
    ) {
      super();
      this.headers = options.headers;
      sockets.push(this as unknown as TestSocket);
    }
    open() {
      this.readyState = FakeSocket.OPEN;
      this.emit("open");
    }
    send(data: string) {
      this.sent.push(JSON.parse(data));
    }
    close() {
      this.readyState = FakeSocket.CLOSED;
      this.emit("close");
    }
    /** Going away, but the close event has not arrived yet. */
    closing() {
      this.readyState = FakeSocket.CLOSING;
    }
    audio(bytes: number[]) {
      this.emit("message", Buffer.from(bytes), true);
    }
    server(message: object) {
      this.emit("message", Buffer.from(JSON.stringify(message)), false);
    }
  }
  return { default: FakeSocket };
});

beforeEach(() => {
  sockets.length = 0;
});

const OPTIONS = { apiKey: "test-key", model: "aura-2-thalia-en" };

function socketAt(i: number): TestSocket {
  const s = sockets[i];
  if (!s) throw new Error(`missing socket ${i}`);
  return s;
}

function turnEvents() {
  return { onAudio: vi.fn(), onDone: vi.fn(), onError: vi.fn() };
}

const types = (s: TestSocket) => s.sent.map((m) => (m.text ? `${m.type}:${m.text}` : m.type));

describe("DeepgramTts", () => {
  it("opens the socket at warm-up with the call's encoding, and ends a turn on Flushed", async () => {
    const tts = new DeepgramTts(OPTIONS);
    expect(tts.name).toBe("deepgram-aura");
    expect(tts.model).toBe("aura-2-thalia-en");
    tts.warmUp("mulaw8k");
    const ws = socketAt(0);
    const url = new URL(ws.url);
    expect(`${url.origin}${url.pathname}`).toBe("wss://api.deepgram.com/v1/speak");
    expect(Object.fromEntries(url.searchParams)).toEqual({
      model: "aura-2-thalia-en",
      encoding: "mulaw",
      sample_rate: "8000",
    });
    expect(ws.headers.Authorization).toBe("Token test-key");
    ws.open();

    const ev = turnEvents();
    const turn = tts.start(ev, "mulaw8k");
    turn.push("I can help.");
    turn.push("Friday is open.");
    turn.finish();
    expect(types(ws)).toEqual(["Speak:I can help. ", "Speak:Friday is open. ", "Flush"]);

    ws.audio([1, 2]);
    expect(Array.from(ev.onAudio.mock.calls[0]?.[0] as Uint8Array)).toEqual([1, 2]);
    ws.server({ type: "Metadata", request_id: "x" });
    expect(ev.onDone).not.toHaveBeenCalled();
    ws.server({ type: "Flushed", sequence_id: 0 });
    expect(ev.onDone).toHaveBeenCalledTimes(1);
    expect(ev.onError).not.toHaveBeenCalled();
    expect(sockets).toHaveLength(1);
    await tts.close();
  });

  it("uses linear16 at 16 kHz for browser calls", async () => {
    const tts = new DeepgramTts(OPTIONS);
    tts.warmUp("pcm16k");
    const params = new URL(socketAt(0).url).searchParams;
    expect([params.get("encoding"), params.get("sample_rate")]).toEqual(["linear16", "16000"]);
    await tts.close();
  });

  it("ends a turn with nothing to say without touching the socket", async () => {
    const tts = new DeepgramTts(OPTIONS);
    tts.warmUp("mulaw8k");
    socketAt(0).open();
    const ev = turnEvents();
    tts.start(ev, "mulaw8k").finish();
    expect(ev.onDone).toHaveBeenCalledTimes(1);
    expect(socketAt(0).sent).toEqual([]);
    await tts.close();
  });

  it("sends Clear on cancel and drops audio until Cleared", async () => {
    const tts = new DeepgramTts(OPTIONS);
    tts.warmUp("mulaw8k");
    const ws = socketAt(0);
    ws.open();
    const ev = turnEvents();
    const turn = tts.start(ev, "mulaw8k");
    turn.push("This will be interrupted.");
    turn.cancel();
    expect(types(ws)).toEqual(["Speak:This will be interrupted. ", "Clear"]);
    ws.audio([7, 7]);
    ws.server({ type: "Cleared", sequence_id: 1 });
    expect(ev.onAudio).not.toHaveBeenCalled();
    expect(ev.onDone).not.toHaveBeenCalled();
    expect(ev.onError).not.toHaveBeenCalled();
    await tts.close();
  });

  it("never plays a cancelled turn's late audio into the next turn, and its Flushed never ends the next turn", async () => {
    const tts = new DeepgramTts(OPTIONS);
    tts.warmUp("mulaw8k");
    const ws = socketAt(0);
    ws.open();
    const a = turnEvents();
    const turnA = tts.start(a, "mulaw8k");
    turnA.push("Old answer.");
    turnA.finish(); // Flush sent
    turnA.cancel(); // barge-in before Flushed
    const b = turnEvents();
    const turnB = tts.start(b, "mulaw8k");
    turnB.push("New answer.");
    // B is held back until the Clear is acknowledged.
    expect(types(ws)).toEqual(["Speak:Old answer. ", "Flush", "Clear"]);

    ws.audio([1]); // late audio for A
    ws.server({ type: "Flushed", sequence_id: 0 }); // A's flush
    expect(b.onAudio).not.toHaveBeenCalled();
    expect(b.onDone).not.toHaveBeenCalled();
    ws.server({ type: "Cleared", sequence_id: 1 });
    expect(types(ws).slice(3)).toEqual(["Speak:New answer. "]);

    ws.audio([2]);
    turnB.finish();
    ws.server({ type: "Flushed", sequence_id: 2 });
    expect(b.onAudio).toHaveBeenCalledTimes(1);
    expect(Array.from(b.onAudio.mock.calls[0]?.[0] as Uint8Array)).toEqual([2]);
    expect(b.onDone).toHaveBeenCalledTimes(1);
    expect(a.onAudio).not.toHaveBeenCalled();
    expect(a.onDone).not.toHaveBeenCalled();
    await tts.close();
  });

  it("reconnects for the next turn after the socket closes", async () => {
    const tts = new DeepgramTts(OPTIONS);
    tts.warmUp("mulaw8k");
    const first = socketAt(0);
    first.open();
    const one = turnEvents();
    const turn1 = tts.start(one, "mulaw8k");
    turn1.push("Hello.");
    turn1.finish();
    first.server({ type: "Flushed", sequence_id: 0 });
    first.close();
    expect(one.onError).not.toHaveBeenCalled();

    const two = turnEvents();
    const turn2 = tts.start(two, "mulaw8k");
    turn2.push("Friday works.");
    expect(sockets).toHaveLength(2);
    const second = socketAt(1);
    expect(second.sent).toEqual([]); // queued until open
    second.open();
    expect(types(second)).toEqual(["Speak:Friday works. "]);
    second.audio([5]);
    expect(two.onAudio).toHaveBeenCalledTimes(1);
    expect(two.onError).not.toHaveBeenCalled();
    await tts.close();
  });

  it("fails only the turn in flight when the socket closes", async () => {
    const tts = new DeepgramTts(OPTIONS);
    tts.warmUp("mulaw8k");
    const ws = socketAt(0);
    ws.open();
    const ev = turnEvents();
    tts.start(ev, "mulaw8k").push("Halfway");
    ws.close();
    expect(ev.onError).toHaveBeenCalledWith(
      expect.objectContaining({ message: "Deepgram TTS connection closed" }),
    );
    await tts.close();
  });

  it("ignores a close from a replaced socket", async () => {
    const tts = new DeepgramTts(OPTIONS);
    tts.warmUp("mulaw8k");
    const first = socketAt(0);
    first.open();
    first.emit("error", new Error("reset")); // replaced on the next send
    const ev = turnEvents();
    tts.start(ev, "mulaw8k").push("Still here.");
    const second = socketAt(1);
    second.open();
    first.close(); // late close from the old socket
    expect(ev.onError).not.toHaveBeenCalled();
    second.audio([9]);
    expect(ev.onAudio).toHaveBeenCalledTimes(1);
    await tts.close();
  });

  it("fails the old socket's turns when a send reconnects while it is still closing", async () => {
    const tts = new DeepgramTts(OPTIONS);
    tts.warmUp("mulaw8k");
    const first = socketAt(0);
    first.open();
    const a = turnEvents();
    tts.start(a, "mulaw8k").push("Turn A on the old socket.");
    first.closing(); // no close event yet

    const b = turnEvents();
    tts.start(b, "mulaw8k").push("Turn B.");
    expect(a.onError).toHaveBeenCalledTimes(1); // not left neither finished nor failed
    expect(sockets).toHaveLength(2);
    const second = socketAt(1);
    second.open();
    expect(types(second)).toEqual(["Speak:Turn B. "]);
    first.close(); // the old close event finally arrives
    expect(a.onError).toHaveBeenCalledTimes(1);
    expect(b.onError).not.toHaveBeenCalled();
    await tts.close();
  });

  it("clears and fails a turn whose Flush is refused, and the next turn still works", async () => {
    const tts = new DeepgramTts(OPTIONS);
    tts.warmUp("mulaw8k");
    const ws = socketAt(0);
    ws.open();
    const a = turnEvents();
    const turnA = tts.start(a, "mulaw8k");
    turnA.push("Too many flushes.");
    turnA.finish();
    ws.server({ type: "Warning", code: "FLUSH_RATE", description: "Flush rate limit exceeded" });
    expect(a.onError).toHaveBeenCalledTimes(1);
    expect(types(ws).at(-1)).toBe("Clear");

    const b = turnEvents();
    const turnB = tts.start(b, "mulaw8k");
    turnB.push("Next.");
    turnB.finish();
    ws.server({ type: "Cleared", sequence_id: 1 });
    ws.server({ type: "Flushed", sequence_id: 2 });
    expect(b.onDone).toHaveBeenCalledTimes(1);
    await tts.close();
  });

  it("does not reconnect after the call ends", async () => {
    const tts = new DeepgramTts(OPTIONS);
    tts.warmUp("mulaw8k");
    socketAt(0).open();
    const ev = turnEvents();
    const turn = tts.start(ev, "mulaw8k");
    await tts.close();
    expect(types(socketAt(0))).toEqual(["Close"]);
    turn.push("Too late.");
    expect(sockets).toHaveLength(1);
    expect(ev.onError).not.toHaveBeenCalled();
  });
});

describe("TTS provider selection", () => {
  const DB = "postgres://parley:x@localhost:5433/parley";
  const REAL = {
    DATABASE_URL_APP: DB,
    PARLEY_PROVIDERS: "real",
    ANTHROPIC_API_KEY: "a",
    ANTHROPIC_MODEL: "m",
    DEEPGRAM_API_KEY: "d",
  };

  it("TTS_KEEP_WARM: reopens the socket as soon as it closes, so the next turn finds it open (ADR 0012)", async () => {
    vi.useFakeTimers();
    try {
      const tts = new DeepgramTts({ ...OPTIONS, keepWarm: true });
      tts.warmUp("mulaw8k");
      socketAt(0).open();
      socketAt(0).close(); // idle close between turns
      await vi.advanceTimersByTimeAsync(0);
      expect(sockets).toHaveLength(2);
      socketAt(1).open();
      const t = turnEvents();
      const stream = tts.start(t, "mulaw8k");
      stream.push("Hello there.");
      // Sent at once on the already-open socket; no new socket was needed.
      expect(sockets).toHaveLength(2);
      expect(socketAt(1).sent).toEqual([{ type: "Speak", text: "Hello there. " }]);
      await tts.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("TTS_KEEP_WARM backs off when reconnects never open, and stops when the call ends", async () => {
    vi.useFakeTimers();
    try {
      const tts = new DeepgramTts({ ...OPTIONS, keepWarm: true });
      tts.warmUp("mulaw8k");
      socketAt(0).close(); // never opened
      await vi.advanceTimersByTimeAsync(249);
      expect(sockets).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(sockets).toHaveLength(2);
      socketAt(1).close(); // never opened again: 500 ms
      await vi.advanceTimersByTimeAsync(499);
      expect(sockets).toHaveLength(2);
      await tts.close();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(sockets).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("without TTS_KEEP_WARM a closed socket stays closed until the next send (the M6 behavior)", async () => {
    vi.useFakeTimers();
    try {
      const tts = new DeepgramTts(OPTIONS);
      tts.warmUp("mulaw8k");
      socketAt(0).open();
      socketAt(0).close();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(sockets).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("defaults to Deepgram Aura with the default voice and needs no Cartesia keys", () => {
    const cfg = loadConfig(REAL);
    expect(cfg.TTS_PROVIDER).toBe("deepgram");
    expect(cfg.DEEPGRAM_TTS_MODEL).toBe("aura-2-thalia-en");
    const tts = createTts(cfg);
    expect(tts).toBeInstanceOf(DeepgramTts);
    expect([tts.name, tts.model]).toEqual(["deepgram-aura", "aura-2-thalia-en"]);
  });

  it("honors DEEPGRAM_TTS_MODEL", () => {
    const tts = createTts(loadConfig({ ...REAL, DEEPGRAM_TTS_MODEL: "aura-2-orion-en" }));
    expect(tts.model).toBe("aura-2-orion-en");
  });

  it("requires the Cartesia keys only with TTS_PROVIDER=cartesia", () => {
    expect(() => loadConfig({ ...REAL, TTS_PROVIDER: "cartesia" })).toThrow(
      /Missing required environment variable CARTESIA_API_KEY/,
    );
    const cfg = loadConfig({
      ...REAL,
      TTS_PROVIDER: "cartesia",
      CARTESIA_API_KEY: "c",
      CARTESIA_VOICE_ID: "v",
    });
    const tts = createTts(cfg);
    expect(tts).toBeInstanceOf(CartesiaTts);
    expect([tts.name, tts.model]).toEqual(["cartesia", "sonic-3"]);
  });

  it("rejects an unknown TTS provider", () => {
    expect(() => loadConfig({ ...REAL, TTS_PROVIDER: "elevenlabs" })).toThrow(/TTS_PROVIDER/);
  });
});

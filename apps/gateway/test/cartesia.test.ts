import { beforeEach, expect, it, vi } from "vitest";
import { CartesiaTts } from "../src/providers/cartesia";

type SentMessage = { context_id: string; transcript?: string; cancel?: boolean };
interface TestSocket {
  sent: SentMessage[];
  readyState: number;
  open(): void;
  close(): void;
  closing(): void;
  emit(event: string, ...args: unknown[]): boolean;
}
const { sockets } = vi.hoisted(() => ({
  sockets: [] as TestSocket[],
}));

vi.mock("ws", async () => {
  const { EventEmitter } = await import("node:events");
  class FakeSocket extends EventEmitter {
    static readonly CONNECTING = 0;
    static readonly OPEN = 1;
    static readonly CLOSING = 2;
    static readonly CLOSED = 3;
    readyState = FakeSocket.CONNECTING;
    sent: SentMessage[] = [];

    constructor() {
      super();
      sockets.push(this);
    }

    open() {
      this.readyState = FakeSocket.OPEN;
      this.emit("open");
    }

    send(data: string) {
      this.sent.push(JSON.parse(data));
    }

    close() {
      this.readyState = 3;
      this.emit("close");
    }

    /** Going away, but the close event has not arrived yet. */
    closing() {
      this.readyState = FakeSocket.CLOSING;
    }
  }
  return { default: FakeSocket };
});

beforeEach(() => {
  sockets.length = 0;
  vi.clearAllMocks();
});

function socketAt(i: number): TestSocket {
  const socket = sockets[i];
  if (!socket) throw new Error(`missing socket ${i}`);
  return socket;
}

/** The server sends one audio chunk for a context. */
function chunk(socket: TestSocket, contextId: string, bytes: number[]) {
  socket.emit(
    "message",
    Buffer.from(
      JSON.stringify({
        type: "chunk",
        context_id: contextId,
        data: Buffer.from(bytes).toString("base64"),
        done: false,
      }),
    ),
  );
}

const options = { apiKey: "unused", voiceId: "fixture", model: "fixture" };
const events = { onAudio: vi.fn(), onDone: vi.fn(), onError: vi.fn() };

it("opens the Cartesia connection during warm-up and reuses it across turn contexts", async () => {
  const tts = new CartesiaTts(options);
  tts.warmUp();
  expect(sockets).toHaveLength(1);
  const socket = sockets[0];
  if (!socket) throw new Error("missing warmed socket");
  expect(socket.sent).toEqual([]);
  socket.open();

  const first = tts.start(events, "mulaw8k");
  first.push("I can help,");
  first.push("Friday is open.");
  first.finish();
  const second = tts.start(events, "mulaw8k");
  second.push("See you Friday.");
  expect(sockets).toHaveLength(1);
  expect(socket.sent.map((msg) => msg.transcript)).toEqual([
    "I can help, ",
    "Friday is open. ",
    "",
    "See you Friday. ",
  ]);
  expect(socket.sent[0]?.context_id).toBe(socket.sent[2]?.context_id);
  expect(socket.sent[3]?.context_id).not.toBe(socket.sent[0]?.context_id);
  expect(socket.sent[0]).toMatchObject({ max_buffer_delay_ms: 0, continue: true });
  await tts.close();
});

it("drops pre-open synthesis for a canceled turn", async () => {
  const tts = new CartesiaTts(options);
  tts.warmUp();
  const first = tts.start(events, "mulaw8k");
  first.push("The caller interrupted.");
  first.cancel();

  const second = tts.start(events, "mulaw8k");
  second.push("This is the next turn.");
  const socket = sockets[0];
  socket?.open();
  expect(socket?.sent.map((msg) => msg.transcript)).toEqual(["This is the next turn. "]);
  await tts.close();
});

it("reconnects for the next turn after the socket closes between turns", async () => {
  const tts = new CartesiaTts(options);
  tts.warmUp();
  const first = socketAt(0);
  first.open();
  const turn1 = tts.start(events, "mulaw8k");
  turn1.push("Hello.");
  turn1.finish();
  first.emit(
    "message",
    Buffer.from(
      JSON.stringify({ type: "done", done: true, context_id: first.sent[0]?.context_id }),
    ),
  );
  expect(events.onDone).toHaveBeenCalledTimes(1);
  first.close(); // the server drops the idle socket

  const onAudio = vi.fn();
  const onError = vi.fn();
  const turn2 = tts.start({ onAudio, onDone: vi.fn(), onError }, "mulaw8k");
  turn2.push("Friday works.");
  expect(sockets).toHaveLength(2);
  const second = socketAt(1);
  second.open();
  expect(second.sent.map((m) => m.transcript)).toEqual(["Friday works. "]);
  chunk(second, second.sent[0]?.context_id ?? "", [1, 2, 3]);
  expect(onAudio).toHaveBeenCalledTimes(1);
  expect(Array.from(onAudio.mock.calls[0]?.[0] as Uint8Array)).toEqual([1, 2, 3]);
  expect(onError).not.toHaveBeenCalled();
  await tts.close();
});

it("ignores a close from the old socket once a new socket is open", async () => {
  const tts = new CartesiaTts(options);
  tts.warmUp();
  const first = socketAt(0);
  first.open();
  // The old socket errors (it will also emit close later).
  first.emit("error", new Error("reset"));

  const onError = vi.fn();
  const onAudio = vi.fn();
  const turn = tts.start({ onAudio, onDone: vi.fn(), onError }, "mulaw8k");
  turn.push("Still here.");
  const second = socketAt(1);
  second.open();
  first.close(); // late close from the replaced socket
  expect(onError).not.toHaveBeenCalled();
  chunk(second, second.sent[0]?.context_id ?? "", [9]);
  expect(onAudio).toHaveBeenCalledTimes(1);
  await tts.close();
});

it("fails only the contexts in flight on the socket that closed", async () => {
  const tts = new CartesiaTts(options);
  tts.warmUp();
  const first = socketAt(0);
  first.open();
  const onError = vi.fn();
  const turn = tts.start({ onAudio: vi.fn(), onDone: vi.fn(), onError }, "mulaw8k");
  turn.push("Halfway through");
  first.close();
  expect(onError).toHaveBeenCalledTimes(1);
  expect(onError).toHaveBeenCalledWith(
    expect.objectContaining({ message: "Cartesia connection closed" }),
  );
  await tts.close();
});

it("queues pushes made before the reconnect finishes and sends them on open", async () => {
  const tts = new CartesiaTts(options);
  tts.warmUp();
  socketAt(0).open();
  socketAt(0).close();

  const turn = tts.start(events, "mulaw8k");
  turn.push("One.");
  turn.push("Two.");
  turn.finish();
  const second = socketAt(1);
  expect(second.sent).toEqual([]);
  second.open();
  expect(second.sent.map((m) => m.transcript)).toEqual(["One. ", "Two. ", ""]);
  expect(new Set(second.sent.map((m) => m.context_id)).size).toBe(1);
  await tts.close();
});

it("drops a queued context on cancel without sending a cancel", async () => {
  const tts = new CartesiaTts(options);
  tts.warmUp();
  socketAt(0).open();
  socketAt(0).close();

  const turn = tts.start(events, "mulaw8k");
  turn.push("Never said.");
  turn.cancel();
  const second = socketAt(1);
  second.open();
  expect(second.sent).toEqual([]);
  await tts.close();
});

it("does not reconnect after the call ends", async () => {
  const tts = new CartesiaTts(options);
  tts.warmUp();
  socketAt(0).open();
  const turn = tts.start(events, "mulaw8k");
  await tts.close();
  turn.push("Too late.");
  expect(sockets).toHaveLength(1);
  expect(events.onError).not.toHaveBeenCalled();
});

it("fails the old socket's contexts when a send reconnects while it is still closing", async () => {
  const tts = new CartesiaTts(options);
  tts.warmUp();
  const first = socketAt(0);
  first.open();
  const a = { onAudio: vi.fn(), onDone: vi.fn(), onError: vi.fn() };
  tts.start(a, "mulaw8k").push("Turn A on the old socket.");
  first.closing(); // no close event yet

  const b = { onAudio: vi.fn(), onDone: vi.fn(), onError: vi.fn() };
  tts.start(b, "mulaw8k").push("Turn B.");
  expect(a.onError).toHaveBeenCalledTimes(1);
  expect(sockets).toHaveLength(2);
  const second = socketAt(1);
  second.open();
  expect(second.sent.map((m) => m.transcript)).toEqual(["Turn B. "]);
  first.close(); // the old close event finally arrives
  expect(a.onError).toHaveBeenCalledTimes(1);
  expect(b.onError).not.toHaveBeenCalled();
  await tts.close();
});

it("does not reconnect for a context the closing socket just failed", async () => {
  const tts = new CartesiaTts(options);
  tts.warmUp();
  const first = socketAt(0);
  first.open();
  const a = { onAudio: vi.fn(), onDone: vi.fn(), onError: vi.fn() };
  const turn = tts.start(a, "mulaw8k");
  turn.push("First sentence.");
  first.closing();
  turn.push("Second sentence."); // its context fails with the old socket
  expect(a.onError).toHaveBeenCalledTimes(1);
  expect(sockets).toHaveLength(1);
  await tts.close();
});

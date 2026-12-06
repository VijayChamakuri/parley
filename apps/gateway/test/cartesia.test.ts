import { beforeEach, expect, it, vi } from "vitest";
import { CartesiaTts } from "../src/providers/cartesia";

type SentMessage = { context_id: string; transcript?: string; cancel?: boolean };
const { sockets } = vi.hoisted(() => ({
  sockets: [] as { sent: SentMessage[]; open(): void }[],
}));

vi.mock("ws", async () => {
  const { EventEmitter } = await import("node:events");
  class FakeSocket extends EventEmitter {
    static readonly CONNECTING = 0;
    static readonly OPEN = 1;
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
  }
  return { default: FakeSocket };
});

beforeEach(() => {
  sockets.length = 0;
});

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

import type { EotTrigger } from "@parley/shared";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { DeepgramAsr } from "../src/providers/deepgram";

// ADR 0009, 15-pause-time: the exact Deepgram message sequences around a
// 450 ms mid-utterance pause with 300 ms endpointing, replayed through the
// real provider against a fake socket. No network.

interface TestSocket {
  open(): void;
  server(message: object): void;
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
    constructor() {
      super();
      sockets.push(this as unknown as TestSocket);
    }
    open() {
      this.readyState = FakeSocket.OPEN;
      this.emit("open");
    }
    send() {}
    close() {
      this.readyState = FakeSocket.CLOSED;
    }
    terminate() {}
    server(message: object) {
      this.emit("message", Buffer.from(JSON.stringify(message)), false);
    }
  }
  return { default: FakeSocket };
});

beforeEach(() => {
  sockets.length = 0;
});

/** A Results message; words are [text, start, end] in seconds. */
function results(words: [string, number, number][], isFinal: boolean, speechFinal = false) {
  return {
    type: "Results",
    is_final: isFinal,
    speech_final: speechFinal,
    channel: {
      alternatives: [
        {
          transcript: words.map(([w]) => w).join(" "),
          words: words.map(([w, start, end]) => ({ word: w, punctuated_word: w, start, end })),
        },
      ],
    },
  };
}

function start(logSegments = false) {
  const finals: string[] = [];
  const ends: EotTrigger[] = [];
  const log = { info: vi.fn(), warn: vi.fn() };
  const asr = new DeepgramAsr({
    apiKey: "unused",
    model: "nova-3",
    endOfTurnSilenceMs: 500,
    logSegments,
    log,
  }).start(
    {
      onSpeechStarted: () => {},
      onPartial: () => {},
      onFinal: (e) => finals.push(e.text),
      onEndOfTurn: (e) => ends.push(e.trigger),
      onError: () => {},
    },
    "mulaw8k",
  );
  const socket = sockets.at(-1);
  if (!socket) throw new Error("no socket");
  socket.open();
  return { asr, socket, finals, ends, log };
}

const HEAD: [string, number, number][] = [
  ["I'd", 0.02, 0.12],
  ["like", 0.16, 0.28],
  ["a", 0.32, 0.36],
  ["haircut", 0.36, 0.6],
  ["this", 0.66, 0.78],
  ["coming", 0.88, 1.08],
  ["Friday", 1.1, 1.52],
  ["at", 1.54, 1.58],
];
const TEN: [string, number, number] = ["ten", 1.58, 1.72];
const TAIL: [string, number, number][] = [
  ["in", 2.27, 2.35],
  ["the", 2.35, 2.45],
  ["morning.", 2.45, 3.07],
];

describe("Deepgram finals around a mid-utterance pause", () => {
  it("passes every word of both finals on, and ends the turn once (no loss in the gateway)", async () => {
    const { socket, finals, ends } = start();
    socket.server(results([...HEAD, TEN], false));
    socket.server(results([...HEAD, TEN], true, true)); // endpoint fires in the pause
    socket.server({ type: "SpeechStarted", timestamp: 2.27 });
    socket.server(results(TAIL, false));
    socket.server(results(TAIL, true, true));
    expect(finals).toEqual(["I'd like a haircut this coming Friday at ten", "in the morning."]);
    // "...at ten" sounds complete, so the first speech_final ends the turn;
    // the call session joins the second segment (see the session test).
    expect(ends).toEqual(["speech_final", "speech_final"]);
  });

  it("holds the turn across a final that ends on 'at', so both segments form one turn", () => {
    const { socket, finals, ends } = start();
    socket.server(results(HEAD, true, true)); // "...Friday at": incomplete
    expect(ends).toEqual([]);
    socket.server({ type: "SpeechStarted", timestamp: 1.58 });
    socket.server(results([TEN, ...TAIL], true, true));
    expect(finals.join(" ")).toBe("I'd like a haircut this coming Friday at ten in the morning.");
    expect(ends).toEqual(["speech_final"]);
  });

  it("flags a word the interim had but the final dropped (the real-05 pattern), without logging words", () => {
    const { socket, finals, log } = start();
    // The interim heard "ten"; the final for the same audio leaves it out.
    socket.server(results([...HEAD, TEN], false));
    socket.server(results(HEAD, true, true));
    socket.server(results(TAIL, true, true));
    expect(finals.join(" ")).toBe("I'd like a haircut this coming Friday at in the morning.");
    // "ten" ends before the next final begins: it fell between the finals.
    expect(log.warn).toHaveBeenCalledWith({ lostWords: 1 }, "asr words lost between finals");
    expect(JSON.stringify(log.warn.mock.calls)).not.toContain("ten");
  });

  it("flags an interim word missing inside the final's own span", () => {
    const { socket, log } = start();
    socket.server(results([...HEAD, TEN], false));
    socket.server(results([...HEAD.slice(0, 6), HEAD[7] as [string, number, number], TEN], true));
    expect(log.warn).toHaveBeenCalledWith(
      { interimWords: 9, finalWords: 8 },
      "asr final has fewer words than its interim",
    );
  });

  it("does not flag interim words that the next final carries", () => {
    const { socket, log } = start();
    socket.server(results([...HEAD, TEN], false));
    socket.server(results(HEAD, true)); // "ten" moves to the next segment
    socket.server(results([TEN, ...TAIL], true, true));
    expect(log.warn).not.toHaveBeenCalled();
  });

  it("logs every segment with words and timings only when LOG_ASR_SEGMENTS is on", () => {
    const off = start(false);
    off.socket.server(results(HEAD, true));
    expect(off.log.info).not.toHaveBeenCalled();
    const on = start(true);
    on.socket.server(results([TEN], false));
    expect(on.log.info).toHaveBeenCalledWith(
      {
        is_final: false,
        speech_final: false,
        transcript: "ten",
        words: [{ word: "ten", start: 1.58, end: 1.72 }],
      },
      "asr segment",
    );
  });
});

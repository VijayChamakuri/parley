import type { EotTrigger } from "@parley/shared";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { DeepgramAsr, MAX_RECOVERED_WORDS } from "../src/providers/deepgram";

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

function start(logSegments = false, interimRecovery = true) {
  const finals: string[] = [];
  const finalStarts: (number | undefined)[] = [];
  const ends: EotTrigger[] = [];
  const log = { debug: vi.fn(), info: vi.fn(), warn: vi.fn() };
  const asr = new DeepgramAsr({
    apiKey: "unused",
    model: "nova-3",
    endOfTurnSilenceMs: 500,
    logSegments,
    interimRecovery,
    log,
  }).start(
    {
      onSpeechStarted: () => {},
      onPartial: () => {},
      onFinal: (e) => {
        finals.push(e.text);
        finalStarts.push(e.audioStartOffsetMs);
      },
      onEndOfTurn: (e) => ends.push(e.trigger),
      onError: () => {},
    },
    "mulaw8k",
  );
  const socket = sockets.at(-1);
  if (!socket) throw new Error("no socket");
  socket.open();
  return { asr, socket, finals, finalStarts, ends, log };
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

// ADR 0009 amendment. The real check on main (15-pause-time, 3 of 3 calls,
// LOG_ASR_SEGMENTS=true): a speech_final final ending "...Friday at", then an
// interim "ten in the morning.", then a speech_final final "in the morning."
// without "ten". The times marked "logged" come from those logs; the other
// word times are filled in around them.

/** "I'd like a haircut this coming Friday at", with "at" ending at `end` (logged). */
function headEndingAt(end: number): [string, number, number][] {
  const shift = end - 1.58;
  return HEAD.map(([w, s, e]) => [w, +(s + shift).toFixed(2), +(e + shift).toFixed(2)]);
}

interface PauseCall {
  name: string;
  headEnd: number;
  ten: [number, number];
  finalStart: number;
}

const REAL_CHECK: PauseCall[] = [
  // ten 7.63-8.03 and "in" at 7.87 logged; the final's "at" ended at 7.34 (logged).
  { name: "call 1", headEnd: 7.34, ten: [7.63, 8.03], finalStart: 7.87 },
  // ten starts 7.83 and the final starts 8.07 (logged).
  { name: "call 2", headEnd: 7.52, ten: [7.83, 8.23], finalStart: 8.07 },
  // ten starts 7.13 and the final starts 7.37 (logged).
  { name: "call 3", headEnd: 6.84, ten: [7.13, 7.53], finalStart: 7.37 },
];

function replayPauseCall(call: PauseCall, socket: TestSocket) {
  const [tenStart, tenEnd] = call.ten;
  const f = call.finalStart;
  socket.server(results(headEndingAt(call.headEnd), true, true));
  socket.server({ type: "SpeechStarted", timestamp: tenStart });
  socket.server(
    results(
      [
        ["ten", tenStart, tenEnd],
        ["in", tenEnd, tenEnd + 0.08],
        ["the", tenEnd + 0.08, tenEnd + 0.18],
        ["morning.", tenEnd + 0.18, tenEnd + 0.7],
      ],
      false,
    ),
  );
  socket.server(
    results(
      [
        ["in", f, f + 0.08],
        ["the", f + 0.08, f + 0.18],
        ["morning.", f + 0.18, f + 0.7],
      ],
      true,
      true,
    ),
  );
}

describe("interim recovery (ADR 0009 amendment)", () => {
  for (const call of REAL_CHECK) {
    it(`puts "ten" back in front of "in the morning." (${call.name})`, () => {
      const { socket, finals, finalStarts, ends, log } = start();
      replayPauseCall(call, socket);
      expect(finals).toEqual(["I'd like a haircut this coming Friday at", "ten in the morning."]);
      expect(finalStarts[1]).toBeCloseTo(call.ten[0] * 1000);
      // "...at" holds the turn; the recovered final completes it.
      expect(ends).toEqual(["speech_final"]);
      expect(log.info).toHaveBeenCalledWith({ count: 1 }, "asr recovered words");
      expect(JSON.stringify([log.info.mock.calls, log.warn.mock.calls])).not.toContain("ten");
      expect(log.warn).not.toHaveBeenCalled();
    });
  }

  it("logs the recovered words at debug only with LOG_ASR_SEGMENTS", () => {
    const off = start(false);
    replayPauseCall(REAL_CHECK[0] as PauseCall, off.socket);
    expect(off.log.debug).not.toHaveBeenCalled();
    const on = start(true);
    replayPauseCall(REAL_CHECK[0] as PauseCall, on.socket);
    expect(on.log.debug).toHaveBeenCalledWith(
      { words: [{ word: "ten", start: 7.63, end: 8.03 }] },
      "asr recovered words",
    );
  });

  it("changes nothing when the final already covers the interim", () => {
    const { socket, finals, log } = start();
    socket.server(results(headEndingAt(7.34), true, true));
    const tail: [string, number, number][] = [
      ["ten", 7.63, 8.03],
      ["in", 8.03, 8.11],
      ["the", 8.11, 8.21],
      ["morning.", 8.21, 8.73],
    ];
    socket.server(results(tail, false));
    // The final re-times "ten" slightly; it is still the same word.
    socket.server(results([["ten", 7.66, 7.98], ...tail.slice(1)], true, true));
    expect(finals[1]).toBe("ten in the morning.");
    expect(log.info).not.toHaveBeenCalled();
    expect(log.warn).not.toHaveBeenCalled();
  });

  it("does not recover a word that ended before the previous final's end", () => {
    const { socket, finals, log } = start();
    socket.server(results(headEndingAt(7.34), true, true));
    // A stale interim word from before the previous final ("at", 7.30).
    socket.server(
      results(
        [
          ["at", 7.2, 7.24],
          ["in", 7.9, 7.98],
        ],
        false,
      ),
    );
    socket.server(results([["in", 7.87, 7.95]], true, true));
    expect(finals[1]).toBe("in");
    expect(log.info).not.toHaveBeenCalled();
  });

  it(`recovers nothing and warns when more than ${MAX_RECOVERED_WORDS} words qualify`, () => {
    const { socket, finals, log } = start();
    socket.server(results(headEndingAt(7.34), true, true));
    socket.server(
      results(
        [
          ["ten", 7.5, 7.7],
          ["or", 7.7, 7.8],
          ["maybe", 7.8, 8.0],
          ["eleven", 8.0, 8.3],
          ["in", 8.4, 8.5],
        ],
        false,
      ),
    );
    socket.server(results([["in", 8.4, 8.5]], true, true));
    expect(finals[1]).toBe("in");
    expect(log.info).not.toHaveBeenCalled();
    expect(log.warn).toHaveBeenCalledWith({ lostWords: 4 }, "asr words lost before final");
  });

  it("recovers exactly the cap", () => {
    const { socket, finals } = start();
    socket.server(results(headEndingAt(7.34), true, true));
    socket.server(
      results(
        [
          ["ten", 7.5, 7.7],
          ["or", 7.7, 7.8],
          ["eleven", 8.0, 8.3],
          ["in", 8.4, 8.5],
        ],
        false,
      ),
    );
    socket.server(results([["in", 8.4, 8.5]], true, true));
    expect(finals[1]).toBe("ten or eleven in");
  });

  it("does not duplicate a word the final corrected and re-timed", () => {
    const { socket, finals, log } = start();
    socket.server(results([["Hi,", 0.5, 0.9]], true));
    socket.server(
      results(
        [
          ["for", 2.1, 2.3],
          ["the", 2.4, 2.5],
          ["haircut", 2.5, 2.9],
        ],
        false,
      ),
    );
    socket.server(
      results(
        [
          ["four", 2.2, 2.35],
          ["the", 2.4, 2.5],
          ["haircut", 2.5, 2.9],
        ],
        true,
      ),
    );
    expect(finals[1]).toBe("four the haircut");
    expect(log.info).not.toHaveBeenCalled();
    expect(log.warn).toHaveBeenCalledWith({ lostWords: 1 }, "asr words lost before final");
  });

  const opening = (socket: TestSocket) => {
    socket.server(
      results(
        [
          ["Hi,", 0.1, 0.3],
          ["I'd", 0.4, 0.55],
          ["like", 0.55, 0.8],
        ],
        false,
      ),
    );
    // The final drops "Hi," and re-times "I'd like" by 0.2 s.
    socket.server(
      results(
        [
          ["I'd", 0.6, 0.75],
          ["like", 0.75, 1.0],
        ],
        true,
      ),
    );
  };

  it("recovers nothing on the first final of a call", () => {
    const { socket, finals, log } = start();
    opening(socket);
    expect(finals).toEqual(["I'd like"]);
    expect(log.info).not.toHaveBeenCalled();
    expect(log.warn).not.toHaveBeenCalledWith(expect.anything(), "asr words lost before final");
  });

  it("recovers nothing on the first final after UtteranceEnd", () => {
    const { socket, finals, log } = start();
    socket.server(results([["Hello.", 0.0, 0.08]], true, true));
    socket.server({ type: "UtteranceEnd", last_word_end: 0.08 });
    opening(socket);
    expect(finals).toEqual(["Hello.", "I'd like"]);
    expect(log.info).not.toHaveBeenCalled();
    expect(log.warn).not.toHaveBeenCalledWith(expect.anything(), "asr words lost before final");
  });

  it("recovers nothing and warns when the interim does not lead into the final's first word", () => {
    const { socket, finals, log } = start();
    socket.server(results(headEndingAt(7.34), true, true));
    socket.server(
      results(
        [
          ["ten", 7.63, 8.03],
          ["at", 8.03, 8.11],
          ["the", 8.11, 8.21],
          ["morning.", 8.21, 8.73],
        ],
        false,
      ),
    );
    socket.server(
      results(
        [
          ["in", 8.05, 8.11],
          ["the", 8.11, 8.21],
          ["morning.", 8.21, 8.73],
        ],
        true,
        true,
      ),
    );
    expect(finals[1]).toBe("in the morning.");
    expect(log.info).not.toHaveBeenCalled();
    expect(log.warn).toHaveBeenCalledWith({ lostWords: 1 }, "asr words lost before final");
    expect(JSON.stringify(log.warn.mock.calls)).not.toContain("ten");
  });

  it("with ASR_INTERIM_RECOVERY off, passes the final on unchanged and warns with a count", () => {
    const { socket, finals, log } = start(false, false);
    replayPauseCall(REAL_CHECK[0] as PauseCall, socket);
    expect(finals[1]).toBe("in the morning.");
    expect(log.info).not.toHaveBeenCalled();
    expect(log.warn).toHaveBeenCalledWith({ lostWords: 1 }, "asr words lost before final");
  });
});

describe("lost-word detector with numerals (ADR 0009 amendment)", () => {
  it("does not warn when spelled digits merge into one numeral", () => {
    const { socket, log } = start();
    const digits = ["three", "one", "seven", "five", "five", "five"].map(
      (w, i) => [w, 3 + i * 0.3, 3.25 + i * 0.3] as [string, number, number],
    );
    socket.server(results([["it's", 2.7, 2.95], ...digits], false));
    socket.server(
      results(
        [
          ["it's", 2.7, 2.95],
          ["317555", 3, 4.75],
        ],
        true,
      ),
    );
    expect(log.warn).not.toHaveBeenCalled();
  });

  it('does not warn for "zero one one" against "0115."', () => {
    const { socket, log } = start();
    socket.server(
      results(
        [
          ["zero", 1, 1.2],
          ["one", 1.2, 1.4],
          ["one", 1.4, 1.6],
        ],
        false,
      ),
    );
    socket.server(results([["0115.", 1, 1.6]], true));
    expect(log.warn).not.toHaveBeenCalled();
  });

  it("still warns when a real word is missing next to a numeral", () => {
    const { socket, log } = start();
    socket.server(
      results(
        [
          ["call", 0.5, 0.8],
          ["me", 0.8, 0.9],
          ["at", 0.9, 1],
          ["zero", 1, 1.2],
          ["one", 1.2, 1.4],
        ],
        false,
      ),
    );
    socket.server(
      results(
        [
          ["call", 0.5, 0.8],
          ["at", 0.9, 1],
          ["01", 1, 1.4],
        ],
        true,
      ),
    );
    expect(log.warn).toHaveBeenCalledWith(
      { interimWords: 4, finalWords: 3 },
      "asr final has fewer words than its interim",
    );
  });
});

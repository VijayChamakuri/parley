import type { EotTrigger } from "@parley/shared";
import { CLIENT_FRAME_SAMPLES } from "@parley/shared";
import { describe, expect, it } from "vitest";
import {
  type EndOfTurnDetails,
  EndOfTurnGate,
  type Schedule,
  soundsIncomplete,
} from "../src/providers/end-of-turn";
import { FakeAsr } from "../src/providers/fake";
import type { AsrEvents } from "../src/providers/types";

/** A manual clock for the gate. */
function manualClock() {
  let now = 0;
  const timers: { at: number; fn: () => void; live: boolean }[] = [];
  const schedule: Schedule = (fn, ms) => {
    const t = { at: now + ms, fn, live: true };
    timers.push(t);
    return () => {
      t.live = false;
    };
  };
  const advance = (ms: number) => {
    now += ms;
    for (const t of timers) {
      if (t.live && t.at <= now) {
        t.live = false;
        t.fn();
      }
    }
  };
  return { schedule, advance, now: () => now };
}

function gate(silenceMs = 500, continuationMs = 0, completeMs = 0) {
  const clock = manualClock();
  const fired: EotTrigger[] = [];
  const details: EndOfTurnDetails[] = [];
  const g = new EndOfTurnGate(
    silenceMs,
    clock.schedule,
    (t, d) => {
      fired.push(t);
      details.push(d);
    },
    continuationMs,
    completeMs,
    clock.now,
  );
  return { g, fired, details, advance: clock.advance };
}

describe("EndOfTurnGate", () => {
  it("speech_final ends the turn at once, exactly once", () => {
    const { g, fired, advance } = gate();
    g.final("hello there");
    g.speechFinal();
    g.speechFinal();
    g.utteranceEnd();
    advance(2000);
    expect(fired).toEqual(["speech_final"]);
  });

  it("the silence timer ends the turn when no new words follow a final", () => {
    const { g, fired, advance } = gate(500);
    g.final("hello there");
    advance(499);
    expect(fired).toEqual([]);
    advance(1);
    g.utteranceEnd(); // too late: already ended
    expect(fired).toEqual(["silence_timer"]);
  });

  it("utterance_end ends the turn when it comes first", () => {
    const { g, fired, advance } = gate(0); // timer disabled
    g.final("hello");
    advance(5000);
    g.utteranceEnd();
    g.speechFinal();
    expect(fired).toEqual(["utterance_end"]);
  });

  it("new words cancel the silence timer; the next final restarts it", () => {
    const { g, fired, advance } = gate(500);
    g.final("I'd like");
    advance(300);
    g.partial("a haircut");
    advance(1000);
    expect(fired).toEqual([]);
    g.final("a haircut tomorrow");
    advance(500);
    expect(fired).toEqual(["silence_timer"]);
  });

  it("ignores empty finals and partials, and triggers before any final", () => {
    const { g, fired, advance } = gate(500);
    g.speechFinal();
    g.utteranceEnd();
    g.final("   ");
    advance(1000);
    g.final("hi");
    g.partial("  ");
    advance(500);
    expect(fired).toEqual(["silence_timer"]);
  });

  it("fires again for the next utterance", () => {
    const { g, fired } = gate(500);
    g.final("one");
    g.speechFinal();
    g.final("two");
    g.speechFinal();
    expect(fired).toEqual(["speech_final", "speech_final"]);
  });
});

describe("Deepgram continuation window", () => {
  it.each([
    ["I'd like a haircut this coming", "Friday at ten in the morning."],
    ["I'd like a haircut and beard trim this coming Thursday", "at eleven."],
    ["My name is Sam Reed, and my number is 317.", "555-0103."],
    ["My name is Sam Reed, and my number is 317.", "555-0114."],
    ["Actually, a beard trim this coming Tuesday.", "At eleven in the morning."],
    ["Can you book me at", "eleven tomorrow?"],
    ["My number is", "317-555-0103."],
  ])("holds the incomplete fragment %s through a 1.2-second pause", (first, rest) => {
    const { g, fired, advance } = gate(500, 1300);
    g.final(first);
    g.speechFinal();
    advance(1000);
    g.utteranceEnd();
    advance(200);
    expect(fired).toEqual([]);

    g.speechStarted();
    advance(200);
    g.partial(rest);
    advance(250);
    expect(fired).toEqual([]);

    g.final(rest);
    g.speechFinal();
    g.utteranceEnd();
    advance(1500);
    expect(fired).toEqual(["speech_final"]);
  });

  it("ends a genuinely abandoned fragment after the bounded window", () => {
    const { g, fired, advance } = gate(500, 1300);
    g.final("I'd like to come in at");
    g.speechFinal();
    advance(1299);
    expect(fired).toEqual([]);
    advance(1);
    expect(fired).toEqual(["silence_timer"]);
    g.final("No thanks.");
    g.speechFinal();
    expect(fired).toEqual(["silence_timer", "speech_final"]);
  });

  it.each(["No thanks.", "A haircut at ten in the morning.", "10.", "My number is 317-555-0103."])(
    "keeps completed utterances on the fast path: %s",
    (text) => {
      const { g, fired } = gate(500, 1300);
      g.final(text);
      g.speechFinal();
      expect(fired).toEqual(["speech_final"]);
    },
  );
});

// ---- FakeAsr stages each trigger on audio time -----------------------------

function frame(amplitude: number): Uint8Array {
  const s = new Int16Array(CLIENT_FRAME_SAMPLES);
  for (let i = 0; i < s.length; i++) s[i] = i % 2 ? -amplitude : amplitude;
  return new Uint8Array(s.buffer);
}

function fakeAsr(options: ConstructorParameters<typeof FakeAsr>[0]) {
  const ends: { trigger: EotTrigger; speechEnd?: number; atMs: number }[] = [];
  let audioMs = 0;
  const events: AsrEvents = {
    onSpeechStarted: () => {},
    onPartial: () => {},
    onFinal: () => {},
    onEndOfTurn: (e) =>
      ends.push({ trigger: e.trigger, speechEnd: e.speechEndAudioOffsetMs, atMs: audioMs }),
    onError: (e) => {
      throw e;
    },
  };
  const stream = new FakeAsr(options).start(events);
  const feed = (amplitude: number, ms: number) => {
    for (let t = 0; t < ms; t += 20) {
      audioMs += 20;
      stream.write(frame(amplitude));
    }
  };
  return { ends, feed };
}

describe("FakeAsr end-of-turn triggers", () => {
  it("speech_final: ends after endpointing silence", () => {
    const { ends, feed } = fakeAsr({});
    feed(4000, 400);
    feed(0, 2000);
    expect(ends).toEqual([{ trigger: "speech_final", speechEnd: 400, atMs: 700 }]);
  });

  it("silence_timer: no speech_final, ends endpointing + 500 ms after speech", () => {
    const { ends, feed } = fakeAsr({ speechFinal: false });
    feed(4000, 400);
    feed(0, 2000);
    expect(ends).toEqual([{ trigger: "silence_timer", speechEnd: 400, atMs: 1200 }]);
  });

  it("utterance_end: no speech_final and the timer disabled", () => {
    const { ends, feed } = fakeAsr({ speechFinal: false, eotSilenceMs: 0 });
    feed(4000, 400);
    feed(0, 2000);
    expect(ends).toEqual([{ trigger: "utterance_end", speechEnd: 400, atMs: 1400 }]);
  });

  it("new speech cancels the silence timer; the turn then ends once", () => {
    const { ends, feed } = fakeAsr({ speechFinal: false, eotSilenceMs: 500 });
    feed(4000, 400);
    feed(0, 400); // final at 700; timer due at 1200
    feed(4000, 400); // caller keeps talking (partials cancel the timer)
    feed(0, 3000);
    expect(ends.map((e) => e.trigger)).toEqual(["silence_timer"]);
    expect(ends[0]?.speechEnd).toBe(1200);
  });
});

describe("EndOfTurnGate: END_OF_TURN_COMPLETE_MS (ADR 0012)", () => {
  // Deepgram-style setup: 500 ms silence, 1300 ms continuation, 250 ms after a complete line.
  const real = () => gate(500, 1300, 250);

  it.each([
    "What openings do you have for a haircut this coming Wednesday morning?", // 13
    "That's enough, I'm just checking.", // 13
    "Can I book this?",
    "I'd like a haircut this coming Friday at ten in the morning.", // 15
    "My name is Sam Reed, and my number is 317-555-0115.", // 15
    "I'd like a haircut and beard trim this coming Thursday at ten.", // 19
  ])("ends a complete sentence after 250 ms: %s", (line) => {
    const { g, fired, details, advance } = real();
    g.final(line);
    advance(249);
    expect(fired).toEqual([]);
    advance(1);
    expect(fired).toEqual(["silence_timer"]);
    expect(details).toEqual([{ reason: "silence_timer", waitMs: 250 }]);
  });

  it.each([
    [
      "the 15-pause-time split before the time",
      "I'd like a haircut this coming Friday at.",
      "Ten in the morning.",
    ],
    ["a split day", "I'd like a haircut this coming Friday.", "At ten in the morning."],
    [
      "the scenario 07 split",
      "What times are available for a haircut and beard trim this",
      "coming Wednesday?",
    ],
    [
      "a phone number split across finals (19)",
      "My name is Sam Reed, and my number is 317.",
      "555-0119.",
    ],
    ["a phone number split mid-group (15)", "And my number is 317-555.", "0115."],
  ])(
    "keeps the continuation window for %s, so a short wait never cuts the caller off",
    (_label, first, rest) => {
      const { g, fired, details, advance } = real();
      g.final(first);
      // The caller pauses longer than both the complete and the ordinary window.
      advance(1200);
      expect(fired).toEqual([]);
      g.final(rest);
      advance(249);
      expect(fired).toEqual([]);
      advance(1);
      expect(fired).toEqual(["silence_timer"]);
      expect(details[0]?.reason).toBe("silence_timer");
    },
  );

  it("ends at the normal silence deadline when a speech onset yields no words", () => {
    const { g, fired, details, advance } = real();
    g.final("Thursday morning.");
    advance(210);
    g.speechStarted();
    advance(40);
    expect(fired).toEqual([]);
    g.partial(" ");
    advance(249);
    expect(fired).toEqual([]);
    g.speechStarted();
    advance(1);
    expect(fired).toEqual(["silence_timer"]);
    expect(details).toEqual([{ reason: "silence_timer", waitMs: 500 }]);
  });

  it("cancels the normal timer on interim words and waits for the new final", () => {
    const { g, fired, details, advance } = real();
    g.final("Thursday morning.");
    advance(210);
    g.speechStarted();
    advance(90);
    g.partial("Actually, Friday");
    advance(300);
    expect(fired).toEqual([]);
    g.final("Actually, Friday morning.");
    advance(249);
    expect(fired).toEqual([]);
    advance(1);
    expect(details).toEqual([{ reason: "silence_timer", waitMs: 250 }]);
  });

  it("reports continuation when the continuation window itself ends the turn", () => {
    const { g, fired, details, advance } = real();
    g.final("My number is 317-555.");
    advance(1300);
    expect(fired).toEqual(["silence_timer"]);
    expect(details).toEqual([{ reason: "continuation", waitMs: 1300 }]);
  });

  it("a line without sentence punctuation keeps the ordinary 500 ms window", () => {
    const { g, fired, advance } = real();
    g.final("yeah sure");
    advance(499);
    expect(fired).toEqual([]);
    advance(1);
    expect(fired).toEqual(["silence_timer"]);
  });

  it("with END_OF_TURN_COMPLETE_MS=0 a complete sentence waits the full 500 ms (the M6 behavior)", () => {
    const { g, fired, advance } = gate(500, 1300, 0);
    g.final("That's enough, I'm just checking.");
    advance(499);
    expect(fired).toEqual([]);
    advance(1);
    expect(fired).toEqual(["silence_timer"]);
  });

  it("records the wait from the last final for speech_final too", () => {
    const { g, details, advance } = real();
    g.final("Hello there.");
    advance(40);
    g.speechFinal();
    expect(details).toEqual([{ reason: "speech_final", waitMs: 40 }]);
  });
});

it.each([
  ["555-0112.", false],
  ["555-011.", true],
  ["My number is 317-555-01.", true],
  ["My number is 317-555-011.", true],
  ["My number is 317-555-0112.", false],
  ["10.", false],
  ["At 9.", false],
])("classifies a trailing fragment %s as incomplete: %s", (text, incomplete) => {
  expect(soundsIncomplete(text)).toBe(incomplete);
});

import type { EotTrigger } from "@parley/shared";
import { CLIENT_FRAME_SAMPLES } from "@parley/shared";
import { describe, expect, it } from "vitest";
import { EndOfTurnGate, type Schedule } from "../src/providers/end-of-turn";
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
  return { schedule, advance };
}

function gate(silenceMs = 500, continuationMs = 0) {
  const clock = manualClock();
  const fired: EotTrigger[] = [];
  const g = new EndOfTurnGate(silenceMs, clock.schedule, (t) => fired.push(t), continuationMs);
  return { g, fired, advance: clock.advance };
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

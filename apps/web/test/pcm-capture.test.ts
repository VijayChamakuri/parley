import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";

// Load the AudioWorklet source with the worklet globals stubbed out.
function loadWorklet(sampleRate: number) {
  const posted: Int16Array[] = [];
  let Processor: (new () => { process(inputs: Float32Array[][]): boolean }) | undefined;
  class AudioWorkletProcessor {
    port = { postMessage: (buffer: ArrayBuffer) => posted.push(new Int16Array(buffer)) };
  }
  const source = readFileSync(
    new URL("../public/worklets/pcm-capture.js", import.meta.url),
    "utf8",
  );
  runInNewContext(source, {
    sampleRate,
    AudioWorkletProcessor,
    registerProcessor: (_name: string, ctor: typeof Processor) => {
      Processor = ctor;
    },
  });
  if (!Processor) throw new Error("registerProcessor was not called");
  return { processor: new Processor(), posted };
}

/** Feed `seconds` of a sine wave in 128-sample render quanta. */
function feed(
  p: { process(inputs: Float32Array[][]): boolean },
  rate: number,
  seconds: number,
  hz: number,
) {
  const total = Math.round(rate * seconds);
  for (let off = 0; off < total; off += 128) {
    const block = new Float32Array(128);
    for (let i = 0; i < 128; i++) block[i] = 0.5 * Math.sin((2 * Math.PI * hz * (off + i)) / rate);
    p.process([[block]]);
  }
}

describe("pcm-capture worklet", () => {
  it.each([48000, 44100, 16000])("turns %d Hz input into 20 ms frames at 16 kHz", (rate) => {
    const { processor, posted } = loadWorklet(rate);
    feed(processor, rate, 1, 200);
    // One second of input gives 50 frames of 320 samples (give or take one partial frame).
    expect(posted.length).toBeGreaterThanOrEqual(49);
    expect(posted.length).toBeLessThanOrEqual(50);
    for (const frame of posted) expect(frame.length).toBe(320);

    // The 200 Hz tone survives: peak near 0.5 * 32767, about 160 zero crossings in 0.4 s (two per cycle).
    const samples = Int16Array.from(posted.slice(10, 30).flatMap((f) => Array.from(f)));
    const peak = Math.max(...samples.map(Math.abs));
    expect(peak).toBeGreaterThan(15000);
    expect(peak).toBeLessThanOrEqual(16384);
    let crossings = 0;
    for (let i = 1; i < samples.length; i++) {
      if ((samples[i - 1] ?? 0) < 0 !== (samples[i] ?? 0) < 0) crossings++;
    }
    expect(crossings).toBeGreaterThanOrEqual(158);
    expect(crossings).toBeLessThanOrEqual(162);
  });

  it("ignores render quanta without input", () => {
    const { processor, posted } = loadWorklet(48000);
    expect(processor.process([[]])).toBe(true);
    expect(posted).toHaveLength(0);
  });
});

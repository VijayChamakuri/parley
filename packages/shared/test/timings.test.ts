import { describe, expect, it } from "vitest";
import { TURN_TIMING_FIELDS, turnLatencyMs, turnTimingsSchema } from "../src";

const base = {
  t_speech_end: 1000,
  t_asr_final: 1150,
  t_llm_first_token: 1400,
  t_tts_first_byte: 1550,
  t_playback_start: 1600,
};

describe("turn timings", () => {
  it("has exactly the five section 3 fields", () => {
    expect(Object.keys(turnTimingsSchema.shape).sort()).toEqual([...TURN_TIMING_FIELDS].sort());
  });

  it("computes turn latency", () => {
    expect(turnLatencyMs(turnTimingsSchema.parse(base))).toBe(600);
  });

  it("returns null latency when a stage is missing", () => {
    expect(turnLatencyMs({ ...base, t_playback_start: null })).toBeNull();
  });

  it("rejects negative or fractional timestamps", () => {
    expect(turnTimingsSchema.safeParse({ ...base, t_asr_final: -1 }).success).toBe(false);
    expect(turnTimingsSchema.safeParse({ ...base, t_asr_final: 1.5 }).success).toBe(false);
  });
});

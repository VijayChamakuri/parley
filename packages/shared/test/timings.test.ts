import { describe, expect, it } from "vitest";
import {
  detailedWaterfallStages,
  EMPTY_LATENCY_DETAILS,
  TURN_TIMING_FIELDS,
  turnLatencyMs,
  turnTimingsSchema,
  waterfallStages,
} from "../src";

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

  it("splits the waterfall into four stages that sum to turn latency", () => {
    const stages = waterfallStages(base);
    expect(stages).toEqual({ asrMs: 150, llmMs: 250, ttsMs: 150, transportMs: 50 });
    const sum = Object.values(stages).reduce((a, b) => (a ?? 0) + (b ?? 0), 0);
    expect(sum).toBe(turnLatencyMs(base));
  });
});

describe("speculative turn waterfall", () => {
  it.each([
    { request: 1100, text: 1400, requestWait: 0, textWait: 150 },
    { request: 1300, text: 1400, requestWait: 50, textWait: 100 },
    { request: 1100, text: 1200, requestWait: 0, textWait: 0 },
  ])(
    "starts the model stage at the later of the request and the decision ($request, $text)",
    ({ request, text, requestWait, textWait }) => {
      const detail = {
        ...EMPTY_LATENCY_DETAILS,
        speculative: "used" as const,
        t_end_of_turn: 1250,
        t_llm_request: request,
        t_llm_first_text: text,
      };
      expect(detailedWaterfallStages(base, detail)).toMatchObject({
        speechToEotMs: 250,
        eotToLlmRequestMs: requestWait,
        llmRequestToTextMs: textWait,
      });
    },
  );
});

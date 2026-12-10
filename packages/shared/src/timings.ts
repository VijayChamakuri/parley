import { z } from "zod";

// Per-turn timestamps from CONTRIBUTING.md section 3. Values are epoch milliseconds,
// or null when the stage did not happen (for example an interrupted turn).

export const TURN_TIMING_FIELDS = [
  "t_speech_end",
  "t_asr_final",
  "t_llm_first_token",
  "t_tts_first_byte",
  "t_playback_start",
] as const;

export type TurnTimingField = (typeof TURN_TIMING_FIELDS)[number];

const epochMs = z.number().int().nonnegative().nullable();

export const turnTimingsSchema = z.object({
  t_speech_end: epochMs,
  t_asr_final: epochMs,
  t_llm_first_token: epochMs,
  t_tts_first_byte: epochMs,
  t_playback_start: epochMs,
});

export type TurnTimings = z.infer<typeof turnTimingsSchema>;

/** Turn latency = t_playback_start - t_speech_end, or null if either is missing. */
export function turnLatencyMs(t: TurnTimings): number | null {
  if (t.t_playback_start === null || t.t_speech_end === null) return null;
  return t.t_playback_start - t.t_speech_end;
}

export interface WaterfallStages {
  /** t_asr_final - t_speech_end */
  asrMs: number | null;
  /** t_llm_first_token - t_asr_final */
  llmMs: number | null;
  /** t_tts_first_byte - t_llm_first_token (includes waiting for the first full sentence) */
  ttsMs: number | null;
  /** t_playback_start - t_tts_first_byte */
  transportMs: number | null;
}

const diff = (later: number | null, earlier: number | null) =>
  later === null || earlier === null ? null : later - earlier;

const nonNegative = (ms: number | null) => (ms === null ? null : Math.max(0, ms));

/** Split a turn into the four waterfall stages from CONTRIBUTING.md section 3. */
export function waterfallStages(t: TurnTimings): WaterfallStages {
  return {
    asrMs: diff(t.t_asr_final, t.t_speech_end),
    llmMs: diff(t.t_llm_first_token, t.t_asr_final),
    ttsMs: diff(t.t_tts_first_byte, t.t_llm_first_token),
    transportMs: diff(t.t_playback_start, t.t_tts_first_byte),
  };
}

export const EMPTY_TURN_TIMINGS: TurnTimings = {
  t_speech_end: null,
  t_asr_final: null,
  t_llm_first_token: null,
  t_tts_first_byte: null,
  t_playback_start: null,
};

/** What the agent was doing when a barge-in stopped it (ADR 0009). */
export const BARGE_IN_STAGES = [
  "filler",
  "template_wait",
  "templated_text",
  "model_text",
  "other",
] as const;
export type BargeInStage = (typeof BARGE_IN_STAGES)[number];

/** How an agent turn's reply was produced (ADR 0008). */
export const ANSWER_PATHS = ["model", "templated"] as const;
export type AnswerPath = (typeof ANSWER_PATHS)[number];

/** Token usage the LLM reported for one request (ADR 0008). */
export const llmUsageSchema = z.object({
  input_tokens: z.number().int().nonnegative(),
  cache_read_input_tokens: z.number().int().nonnegative(),
  cache_creation_input_tokens: z.number().int().nonnegative(),
});
export type LlmUsage = z.infer<typeof llmUsageSchema>;

/**
 * ADR 0012: timing of one LLM request, on the gateway clock (epoch ms). Null
 * when the moment never came (an aborted request, a reply without tools).
 */
export const llmTimingSchema = z.object({
  t_request: z.number(),
  t_first_event: z.number().nullable(),
  t_first_text: z.number().nullable(),
  /** The first tool_use block was complete (content_block_stop). */
  t_tool_ready: z.number().nullable(),
  /** message_stop: the whole message arrived. */
  t_message_stop: z.number().nullable(),
  output_tokens: z.number().int().nonnegative().nullable(),
  /** Thinking blocks in the reply (thinking text itself is never kept). */
  thinking_blocks: z.number().int().nonnegative(),
  /** The effort sent in output_config, or null when none was sent. */
  effort: z.string().nullable(),
  /** Started before the end of turn (SPECULATIVE_LLM). */
  speculative: z.boolean().optional(),
  discarded: z.boolean().optional(),
});
export type LlmTiming = z.infer<typeof llmTimingSchema>;

/**
 * ADR 0012: why the caller's turn ended. "continuation" is the silence timer
 * of the longer window for a line that sounded unfinished.
 */
export const EOT_REASONS = [
  "speech_final",
  "silence_timer",
  "utterance_end",
  "continuation",
] as const;
export type EotReason = (typeof EOT_REASONS)[number];

/** ADR 0012: what happened to a speculative model request for this turn. */
export const SPECULATIVE_OUTCOMES = ["used", "discarded", "off"] as const;
export type SpeculativeOutcome = (typeof SPECULATIVE_OUTCOMES)[number];

/** M4.5 measurements, nullable when the milestone was never reached. */
export const turnLatencyDetailsSchema = z.object({
  t_end_of_turn: epochMs,
  t_llm_request: epochMs,
  t_llm_first_text: epochMs,
  t_tts_text_release: epochMs,
  tool_model_ms: epochMs,
  tool_execution_ms: epochMs,
  /** ADR 0008; absent on older rows and on fixed lines. */
  answer_path: z.enum(ANSWER_PATHS).optional(),
  /** ADR 0008: one entry per LLM request that reported usage; absent on older rows. */
  llm_usage: z.array(llmUsageSchema).optional(),
  /**
   * ADR 0009: when the first audio of the actual answer was sent: the
   * templated answer, or the first model text after the last tool round;
   * never the filler or a "let me check" line before a tool.
   */
  t_answer_audio: epochMs.optional(),
  /** ADR 0009: tool-backed times ("HH:MM") the agent offered in this turn. */
  offered_starts: z.array(z.string()).optional(),
  /** ADR 0009: what was playing when the caller barged in. */
  barge_in_stage: z.enum(BARGE_IN_STAGES).optional(),
  /** ADR 0012: one entry per LLM request of this turn; absent on older rows. */
  llm_timing: z.array(llmTimingSchema).optional(),
  /** ADR 0012: what ended the caller's turn this turn answers. */
  eot_trigger: z.enum(EOT_REASONS).optional(),
  /** ADR 0012: ms from the caller's last final segment to the end of turn. */
  eot_wait_ms: z.number().nullable().optional(),
  /** The answer segment's own synthesis timestamps, including when buffered. */
  t_answer_tts_release: epochMs.optional(),
  t_answer_tts_byte: epochMs.optional(),
  /** ADR 0012: whether a speculative request served this turn. */
  speculative: z.enum(SPECULATIVE_OUTCOMES).optional(),
  /** How long the adopted speculative request ran before the turn decision. */
  speculative_head_start_ms: z.number().int().nonnegative().optional(),
  /** ADR 0012: speculative requests discarded since the previous agent turn. */
  speculative_discarded: z.number().int().nonnegative().optional(),
});

export type TurnLatencyDetails = z.infer<typeof turnLatencyDetailsSchema>;

export const EMPTY_LATENCY_DETAILS: TurnLatencyDetails = {
  t_end_of_turn: null,
  t_llm_request: null,
  t_llm_first_text: null,
  t_tts_text_release: null,
  tool_model_ms: null,
  tool_execution_ms: null,
};

export function detailedWaterfallStages(
  t: TurnTimings,
  details: TurnLatencyDetails | null | undefined,
  fillerSpoken = false,
) {
  const d = details ?? EMPTY_LATENCY_DETAILS;
  const requestToText = diff(
    d.t_llm_first_text,
    d.speculative === "used" && d.t_llm_request !== null && d.t_end_of_turn !== null
      ? Math.max(d.t_llm_request, d.t_end_of_turn)
      : d.t_llm_request,
  );
  return {
    speechToEotMs: diff(d.t_end_of_turn, t.t_speech_end),
    // A speculative request is sent before the end of turn (ADR 0012): that
    // wait is zero, not negative.
    eotToLlmRequestMs: nonNegative(diff(d.t_llm_request, d.t_end_of_turn)),
    llmRequestToTextMs: d.speculative === "used" ? nonNegative(requestToText) : requestToText,
    textToTtsMs: fillerSpoken ? null : diff(d.t_tts_text_release, d.t_llm_first_text),
    ttsSynthesisMs: diff(t.t_tts_first_byte, d.t_tts_text_release),
    toolModelMs: d.tool_model_ms,
    toolExecutionMs: d.tool_execution_ms,
    toolTotalMs:
      d.tool_model_ms === null || d.tool_execution_ms === null
        ? null
        : d.tool_model_ms + d.tool_execution_ms,
  };
}

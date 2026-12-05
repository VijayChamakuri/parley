import { z } from "zod";

// Per-turn timestamps from AGENTS.md section 3. Values are epoch milliseconds,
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

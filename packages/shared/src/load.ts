import { z } from "zod";
import { benchmarkRunIdSchema } from "./scenario";

// The load test's results file (M6, ADR 0011): results/m6-load-RUN_ID.json.
// It measures the gateway with fake providers over the local Twilio media
// protocol; it says nothing about provider rate limits, network or real
// telephony.

export const LOAD_SCHEMA = "parley.m6.load.v1";

export const LOAD_MEASURES =
  "The Parley gateway alone, with fake ASR, LLM and TTS, driven over the local Twilio Media Streams protocol on one machine. It does not measure provider rate limits or latency, network, or real telephony.";

/** Pass thresholds, fixed in ADR 0011 before any capacity run. */
export const LOAD_THRESHOLDS = {
  /** Every call in a step completes. */
  maxFailedCalls: 0,
  /** Turn latency p95 may grow at most this much over the 1-call step's p95. */
  p95OverBaselineMs: 250,
  /** Event-loop lag p99 at or under this; above it, 20 ms audio frames go out late. */
  eventLoopLagP99Ms: 50,
} as const;

const nullableMs = z.number().nullable();

export const loadStepSchema = z.object({
  concurrent_calls: z.number().int().positive(),
  completed: z.number().int().nonnegative(),
  failed: z.number().int().nonnegative(),
  failure_reasons: z.record(z.string(), z.number().int()),
  turn_latency_ms: z.object({
    n: z.number().int().nonnegative(),
    p50: nullableMs,
    p95: nullableMs,
  }),
  event_loop_lag_p99_ms: z.number(),
  event_loop_lag_max_ms: z.number(),
  cpu_percent_mean: z.number(),
  cpu_percent_max: z.number(),
  rss_mb_max: z.number(),
  duration_ms: z.number().int(),
  passed: z.boolean(),
  /** Which thresholds failed. */
  failed_checks: z.array(z.string()),
});
export type LoadStep = z.infer<typeof loadStepSchema>;

export const loadReportSchema = z.object({
  schema: z.literal(LOAD_SCHEMA),
  run_id: benchmarkRunIdSchema,
  git_sha: z.string(),
  git_dirty: z.boolean(),
  command: z.string(),
  created_at: z.string(),
  measures: z.string(),
  machine: z.object({
    cpu_model: z.string(),
    cpu_cores: z.number().int(),
    memory_gb: z.number(),
    os: z.string(),
    node: z.string(),
  }),
  plan: z.object({
    steps: z.array(z.number().int().positive()),
    turns_per_call: z.number().int().positive(),
    frame_ms: z.number().int(),
    providers: z.literal("fake"),
  }),
  thresholds: z.object({
    max_failed_calls: z.number().int(),
    p95_over_baseline_ms: z.number(),
    event_loop_lag_p99_ms: z.number(),
  }),
  steps: z.array(loadStepSchema),
  capacity: z.object({
    concurrent_calls: z.number().int().nullable(),
    rule: z.string(),
  }),
  /**
   * True when the last step passed: the plan ran out before the gateway did,
   * so capacity is at least concurrent_calls, not a measured ceiling.
   */
  capacity_is_lower_bound: z.boolean(),
});
export type LoadReport = z.infer<typeof loadReportSchema>;

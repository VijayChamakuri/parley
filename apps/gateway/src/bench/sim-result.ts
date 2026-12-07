import {
  benchmarkRunIdSchema,
  calendarDateSchema,
  calendarTimeSchema,
  providerModeSchema,
  scenarioIdSchema,
  twilioCallSidSchema,
} from "@parley/shared";
import { z } from "zod";

const ms = z.number().int().nonnegative();
const simCallSchema = z.object({
  scenario_id: scenarioIdSchema,
  call_sid: twilioCallSidSchema,
  outbound_frame_ms: z.array(ms),
  marks: z.array(
    z.object({
      name: z.string(),
      received_ms: ms,
      acknowledged_ms: ms.nullable(),
      cleared: z.boolean(),
    }),
  ),
  clears: z.array(z.object({ at_ms: ms, frame_count: ms })),
  caller_turns: z.array(
    z.object({
      turn: z.number().int().positive(),
      started_ms: ms,
      ended_ms: ms.nullable(),
      agent_playback_start_ms: ms.optional(),
      requested_barge_in_after_ms: ms.optional(),
    }),
  ),
  elapsed_ms: ms,
  error: z.string().nullable(),
});

export const simResultSchema = z
  .object({
    schema: z.literal("parley.m4.sim.v1"),
    run_id: benchmarkRunIdSchema,
    mode: providerModeSchema,
    git_sha: z.string().regex(/^[0-9a-f]{40,64}$/),
    command: z.string().min(1),
    /** Pinned calendar date (ADR 0009 amendment); null or absent means the real date. */
    calendar_date: calendarDateSchema.nullable().optional(),
    calendar_time: calendarTimeSchema.nullable().optional(),
    scenario_ids: z.array(scenarioIdSchema).min(1).max(40),
    calls: z.array(simCallSchema).min(1).max(40),
  })
  .refine(
    (r) =>
      r.calls.length === r.scenario_ids.length &&
      r.calls.every((call, i) => call.scenario_id === r.scenario_ids[i]) &&
      new Set(r.calls.map((call) => call.call_sid)).size === r.calls.length &&
      new Set(r.scenario_ids).size === r.scenario_ids.length,
    "Calls and scenario IDs must correspond one-to-one",
  );

export type SimCall = z.infer<typeof simCallSchema>;
export type SimResult = z.infer<typeof simResultSchema>;

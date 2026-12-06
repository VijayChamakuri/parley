import {
  detailedWaterfallStages,
  type LlmUsage,
  type Scenario,
  type TurnLatencyDetails,
  type TurnTimings,
  turnLatencyMs,
  waterfallStages,
} from "@parley/shared";
import { summarize } from "../measure/stats";
import type { SimCall, SimResult } from "./sim-result";

export interface AgentInput extends TurnTimings {
  idx: number;
  end_reason: string | null;
  latency_details?: TurnLatencyDetails | null;
  t_tool_start?: number | null;
  filler_spoken?: boolean;
  t_barge_in_start: number | null;
  t_playback_stop: number | null;
}

export interface ObservedCall {
  id: string;
  channel: string;
  mode: string | null;
  status: string;
  outcome: string | null;
  bookings: { service: string; weekday: string; start: string; start_at_ms: number }[];
  turns: AgentInput[];
  offers_alternative: boolean;
  real_sms_sent: number;
}

export function scoreScenario(
  scenario: Scenario,
  observed: ObservedCall | null,
  simulation: SimCall,
  mode: SimResult["mode"],
) {
  const expect = scenario.expect;
  const failures: string[] = [];
  if (simulation.error) failures.push("media_error");
  if (!observed) {
    failures.push("call_not_found");
  } else {
    if (observed.channel !== "sim") failures.push("wrong_channel");
    if (observed.mode !== mode) failures.push("wrong_mode");
    if (observed.status !== "completed") failures.push("call_not_completed");
    if (observed.outcome !== expect.outcome) failures.push("wrong_outcome");
    if (observed.turns.length > expect.max_agent_turns) failures.push("too_many_agent_turns");
    const needBarges = scenario.caller_turns.filter(
      (t) => t.barge_in_after_ms !== undefined,
    ).length;
    const heardBarges = observed.turns.filter((t) => t.end_reason === "barge_in").length;
    if (heardBarges < needBarges || simulation.clears.length < needBarges)
      failures.push("barge_in_missing");
    if (expect.offers_alternative && !observed.offers_alternative)
      failures.push("alternative_not_offered");

    if (expect.must_not.includes("booking") && observed.bookings.length)
      failures.push("forbidden_booking");
    if (expect.must_not.includes("second_booking") && observed.bookings.length > 1)
      failures.push("second_booking");
    if (expect.must_not.includes("sent_sms") && observed.real_sms_sent)
      failures.push("real_sms_sent");
    if (expect.booking) {
      const candidates = observed.bookings;
      if (!candidates.length) failures.push("booking_missing");
      else {
        const service = candidates.filter((b) => b.service === expect.booking?.service);
        const weekday = service.filter((b) => b.weekday === expect.booking?.weekday);
        if (!service.length) failures.push("wrong_service");
        else if (!weekday.length) failures.push("wrong_weekday");
        else if (!weekday.some((b) => b.start === expect.booking?.start))
          failures.push("wrong_start");
      }
    }
  }

  const turns = (observed?.turns ?? []).map((turn) => ({
    ...turn,
    // ADR 0008: whether the reply came from the model or a template. Rows
    // from before ADR 0008 carry no path; their replies all came from the model.
    answer_path: turn.latency_details?.answer_path ?? null,
    turn_latency_ms: turnLatencyMs(turn),
    // ADR 0009: caller speech end to the first audio of the actual answer.
    answer_latency_ms: answerLatencyMs(turn),
    barge_in_latency_ms:
      turn.t_barge_in_start !== null && turn.t_playback_stop !== null
        ? turn.t_playback_stop - turn.t_barge_in_start
        : null,
    tool_usage: toolUsage(turn),
    path: answerPath(turn),
    stages_ms: {
      ...waterfallStages(turn),
      ...detailedWaterfallStages(turn, turn.latency_details, turn.filler_spoken),
    },
  }));
  return {
    scenario_id: scenario.id,
    expected: expect,
    simulation,
    observed: observed ? { ...observed, turns } : null,
    passed: failures.length === 0,
    failures,
  };
}

function answerLatencyMs(turn: AgentInput): number | null {
  const answer = turn.latency_details?.t_answer_audio;
  return answer == null || turn.t_speech_end === null ? null : answer - turn.t_speech_end;
}

function toolUsage(turn: AgentInput): "tool" | "no-tool" {
  return turn.t_tool_start != null || turn.latency_details?.tool_model_ms != null
    ? "tool"
    : "no-tool";
}

/** templated, model after a tool, or no tool at all (ADR 0008). */
function answerPath(turn: AgentInput): "templated" | "model_with_tool" | "no_tool" {
  if (turn.latency_details?.answer_path === "templated") return "templated";
  return toolUsage(turn) === "tool" ? "model_with_tool" : "no_tool";
}

export type ScenarioScore = ReturnType<typeof scoreScenario>;

/**
 * Prompt cache use across the run's LLM requests that reported usage
 * (ADR 0008). Rates are null when no request reported usage.
 */
export function summarizeCache(usage: readonly LlmUsage[]) {
  const sum = (pick: (u: LlmUsage) => number) => usage.reduce((total, u) => total + pick(u), 0);
  const read = sum((u) => u.cache_read_input_tokens);
  const input = read + sum((u) => u.input_tokens) + sum((u) => u.cache_creation_input_tokens);
  const hits = usage.filter((u) => u.cache_read_input_tokens > 0).length;
  return {
    requests: usage.length,
    requests_with_cache_read: hits,
    request_hit_rate: usage.length ? hits / usage.length : null,
    input_tokens: input,
    cache_read_input_tokens: read,
    token_hit_rate: input ? read / input : null,
  };
}

export function summarizeScores(scores: readonly ScenarioScore[]) {
  const turns = scores.flatMap((score) => score.observed?.turns ?? []);
  const metric = (pick: (turn: (typeof turns)[number]) => number | null) =>
    summarize(
      turns.flatMap((turn) => {
        const ms = pick(turn);
        return ms === null ? [] : [ms];
      }),
    );
  const passed = scores.filter((score) => score.passed).length;
  return {
    turn_latency_ms: metric((turn) => turn.turn_latency_ms),
    barge_in_latency_ms: metric((turn) => turn.barge_in_latency_ms),
    waterfall: {
      asr: metric((turn) => turn.stages_ms.asrMs),
      llm: metric((turn) => turn.stages_ms.llmMs),
      tts: metric((turn) => turn.stages_ms.ttsMs),
      transport: metric((turn) => turn.stages_ms.transportMs),
    },
    waterfall_detail: {
      speech_to_eot: metric((turn) => turn.stages_ms.speechToEotMs),
      eot_to_llm_request: metric((turn) => turn.stages_ms.eotToLlmRequestMs),
      llm_request_to_text: metric((turn) => turn.stages_ms.llmRequestToTextMs),
      text_to_tts: metric((turn) => turn.stages_ms.textToTtsMs),
      tts_synthesis: metric((turn) => turn.stages_ms.ttsSynthesisMs),
      tool_model: metric((turn) => turn.stages_ms.toolModelMs),
      tool_execution: metric((turn) => turn.stages_ms.toolExecutionMs),
      tool_total: metric((turn) => turn.stages_ms.toolTotalMs),
    },
    turn_latency_by_tool: {
      tool: metric((turn) => (turn.tool_usage === "tool" ? turn.turn_latency_ms : null)),
      no_tool: metric((turn) => (turn.tool_usage === "no-tool" ? turn.turn_latency_ms : null)),
    },
    turn_latency_by_path: {
      templated: metric((turn) => (turn.path === "templated" ? turn.turn_latency_ms : null)),
      model_with_tool: metric((turn) =>
        turn.path === "model_with_tool" ? turn.turn_latency_ms : null,
      ),
      no_tool: metric((turn) => (turn.path === "no_tool" ? turn.turn_latency_ms : null)),
    },
    // Absent n (0) on runs recorded before ADR 0009.
    answer_latency_ms: metric((turn) => turn.answer_latency_ms),
    answer_latency_by_path: {
      templated: metric((turn) => (turn.path === "templated" ? turn.answer_latency_ms : null)),
      model_with_tool: metric((turn) =>
        turn.path === "model_with_tool" ? turn.answer_latency_ms : null,
      ),
      no_tool: metric((turn) => (turn.path === "no_tool" ? turn.answer_latency_ms : null)),
    },
    cache: summarizeCache(turns.flatMap((turn) => turn.latency_details?.llm_usage ?? [])),
    task_success: {
      n: scores.length,
      passed,
      total: scores.length,
      rate: scores.length ? passed / scores.length : null,
    },
  };
}

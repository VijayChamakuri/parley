import {
  detailedWaterfallStages,
  type EotReason,
  type LlmTiming,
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
  discarded_llm_timing?: LlmTiming[];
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
    answer_stages_ms: answerStages(turn),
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

const gap = (start?: number | null, end?: number | null) =>
  start == null || end == null ? null : Math.max(0, end - start);

function answerStages(turn: AgentInput) {
  const detail = turn.latency_details;
  const first = detail?.llm_timing?.find((request) => !request.discarded);
  const answerByte = detail?.t_answer_tts_byte;
  const answerAudio = detail?.t_answer_audio;
  return {
    speech_to_eot: gap(turn.t_speech_end, detail?.t_end_of_turn),
    first_model_round: gap(first?.t_request, first?.t_message_stop),
    tool_execution: detail?.tool_execution_ms ?? null,
    filler_gate: turn.filler_spoken
      ? gap(answerByte, answerAudio)
      : answerByte != null && answerAudio != null
        ? 0
        : null,
    answer_tts: gap(detail?.t_answer_tts_release, answerByte),
  };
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
  const requests = [
    ...turns.flatMap((turn) => turn.latency_details?.llm_timing ?? []),
    ...scores.flatMap((score) => score.observed?.discarded_llm_timing ?? []),
  ];
  const requestMetric = (pick: (request: LlmTiming) => number | null) =>
    summarize(requests.map(pick).filter((value): value is number => value !== null));
  const answerWaterfall = (path: ReturnType<typeof answerPath>) => {
    const stage = (key: keyof ReturnType<typeof answerStages>) =>
      metric((turn) =>
        turn.path === path && turn.answer_latency_ms !== null ? turn.answer_stages_ms[key] : null,
      );
    return {
      speech_to_eot: stage("speech_to_eot"),
      first_model_round: stage("first_model_round"),
      tool_execution: stage("tool_execution"),
      filler_gate: stage("filler_gate"),
      answer_tts: stage("answer_tts"),
    };
  };
  const eot = (reason: EotReason) => {
    const matching = turns.filter((turn) => turn.latency_details?.eot_trigger === reason);
    const durations = (values: (number | null | undefined)[]) =>
      summarize(values.filter((value): value is number => value != null));
    return {
      count: matching.length,
      speech_to_eot: durations(matching.map((turn) => turn.stages_ms.speechToEotMs)),
      final_to_eot: durations(matching.map((turn) => turn.latency_details?.eot_wait_ms)),
    };
  };
  const passed = scores.filter((score) => score.passed).length;
  const headStart = metric((turn) => turn.latency_details?.speculative_head_start_ms ?? null);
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
    llm_ttft_ms: requestMetric((request) => gap(request.t_request, request.t_first_event)),
    llm_first_text_ms: requestMetric((request) => gap(request.t_request, request.t_first_text)),
    llm_tool_ready_ms: requestMetric((request) => gap(request.t_request, request.t_tool_ready)),
    llm_output_tokens: requestMetric((request) => request.output_tokens),
    llm_requests_with_thinking: requests.filter((request) => request.thinking_blocks > 0).length,
    speculative_discarded: requests.filter((request) => request.discarded).length,
    ...(headStart.n > 0 ? { speculative_head_start_ms: headStart } : {}),
    eot_by_trigger: {
      speech_final: eot("speech_final"),
      silence_timer: eot("silence_timer"),
      utterance_end: eot("utterance_end"),
      continuation: eot("continuation"),
    },
    answer_waterfall: {
      templated: answerWaterfall("templated"),
      model_with_tool: answerWaterfall("model_with_tool"),
      no_tool: answerWaterfall("no_tool"),
    },
    task_success: {
      n: scores.length,
      passed,
      total: scores.length,
      rate: scores.length ? passed / scores.length : null,
    },
  };
}

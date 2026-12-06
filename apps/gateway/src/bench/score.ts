import { type Scenario, type TurnTimings, turnLatencyMs, waterfallStages } from "@parley/shared";
import { summarize } from "../measure/stats";
import type { SimCall, SimResult } from "./sim-result";

export interface AgentInput extends TurnTimings {
  idx: number;
  end_reason: string | null;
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
    turn_latency_ms: turnLatencyMs(turn),
    barge_in_latency_ms:
      turn.t_barge_in_start !== null && turn.t_playback_stop !== null
        ? turn.t_playback_stop - turn.t_barge_in_start
        : null,
    stages_ms: waterfallStages(turn),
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

export type ScenarioScore = ReturnType<typeof scoreScenario>;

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
    task_success: {
      n: scores.length,
      passed,
      total: scores.length,
      rate: scores.length ? passed / scores.length : null,
    },
  };
}

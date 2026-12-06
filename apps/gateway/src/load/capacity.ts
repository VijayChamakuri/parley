import { LOAD_THRESHOLDS, type LoadStep } from "@parley/shared";

export type StepMeasure = Omit<LoadStep, "passed" | "failed_checks">;

export const CAPACITY_RULE =
  "The highest concurrency step that passed, with every lower step passing too. A step passes when no call failed, turn latency p95 is at most 250 ms above the 1-call step's p95, and event-loop lag p99 is at most 50 ms (ADR 0011).";

/** Which thresholds a step fails, judged against the baseline (first) step's p95. */
export function failedChecks(step: StepMeasure, baselineP95: number | null): string[] {
  const failed: string[] = [];
  if (step.failed > LOAD_THRESHOLDS.maxFailedCalls) failed.push("failed_calls");
  const p95 = step.turn_latency_ms.p95;
  if (p95 === null) failed.push("no_turns_measured");
  else if (baselineP95 !== null && p95 > baselineP95 + LOAD_THRESHOLDS.p95OverBaselineMs) {
    failed.push("turn_latency_p95");
  }
  if (step.event_loop_lag_p99_ms > LOAD_THRESHOLDS.eventLoopLagP99Ms) failed.push("event_loop_lag");
  return failed;
}

/**
 * Judge every step and find capacity: the last step of the unbroken passing
 * run. When the last step passed too, the plan ran out before the gateway
 * did, so capacity is only a lower bound.
 */
export function judge(steps: StepMeasure[]): {
  steps: LoadStep[];
  capacity: number | null;
  lowerBound: boolean;
} {
  const baseline = steps[0]?.turn_latency_ms.p95 ?? null;
  const judged = steps.map((s) => {
    const failed_checks = failedChecks(s, baseline);
    return { ...s, passed: failed_checks.length === 0, failed_checks };
  });
  let capacity: number | null = null;
  for (const s of judged) {
    if (!s.passed) break;
    capacity = s.concurrent_calls;
  }
  return { steps: judged, capacity, lowerBound: judged.at(-1)?.passed === true };
}

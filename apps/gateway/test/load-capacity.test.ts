import { LOAD_MEASURES, LOAD_SCHEMA, loadReportSchema } from "@parley/shared";
import { describe, expect, it } from "vitest";
import { capacityLine, renderCapacityMarkdown } from "../src/bench/capacity-markdown";
import { judge, type StepMeasure } from "../src/load/capacity";

// Capacity rule (ADR 0011): the highest step that passes, with every lower
// step passing. Thresholds: no failed call, p95 within 250 ms of the 1-call
// step's p95, event-loop lag p99 at most 50 ms.

const step = (n: number, over: Partial<StepMeasure> = {}): StepMeasure => ({
  concurrent_calls: n,
  completed: n,
  failed: 0,
  failure_reasons: {},
  turn_latency_ms: { n: n * 3, p50: 450, p95: 500 },
  event_loop_lag_p99_ms: 15,
  event_loop_lag_max_ms: 30,
  cpu_percent_mean: 10,
  cpu_percent_max: 20,
  rss_mb_max: 150,
  duration_ms: 10_000,
  ...over,
});

describe("load test capacity", () => {
  it("is the last step of the unbroken passing run", () => {
    const { steps, capacity } = judge([
      step(1),
      step(5),
      step(10, { turn_latency_ms: { n: 30, p50: 500, p95: 750 } }),
      step(20, { turn_latency_ms: { n: 60, p50: 600, p95: 751 } }),
    ]);
    expect(capacity).toBe(10);
    expect(steps.map((s) => s.passed)).toEqual([true, true, true, false]);
    expect(steps[3]?.failed_checks).toEqual(["turn_latency_p95"]);
  });

  it("fails a step with any failed call, or with event-loop lag over 50 ms", () => {
    const { steps, capacity } = judge([
      step(1),
      step(5, { failed: 1, completed: 4 }),
      step(10, { event_loop_lag_p99_ms: 51 }),
    ]);
    expect(steps[1]?.failed_checks).toEqual(["failed_calls"]);
    expect(steps[2]?.failed_checks).toEqual(["event_loop_lag"]);
    expect(capacity).toBe(1);
  });

  it("has no capacity when even the 1-call step fails", () => {
    expect(judge([step(1, { failed: 1, completed: 0 })]).capacity).toBeNull();
    expect(
      judge([step(1, { turn_latency_ms: { n: 0, p50: null, p95: null } })]).capacity,
    ).toBeNull();
  });
});

describe("BENCHMARKS.md capacity section", () => {
  it("is a placeholder until a load report is committed", async () => {
    const { renderCapacityMarkdown } = await import("../src/bench/capacity-markdown");
    const md = renderCapacityMarkdown([]);
    expect(md).toContain("| [machine] | [concurrent calls] | [command] |");
    expect(md).toContain("not provider rate limits");
  });
});

describe("capacity is a lower bound when every step passes (review fix)", () => {
  const report = (steps: StepMeasure[]) => {
    const { steps: judged, capacity, lowerBound } = judge(steps);
    return loadReportSchema.parse({
      schema: LOAD_SCHEMA,
      run_id: "fixture",
      git_sha: "abc1234",
      git_dirty: false,
      command: "pnpm load --run-id fixture",
      created_at: "2026-12-07T00:00:00.000Z",
      measures: LOAD_MEASURES,
      machine: { cpu_model: "Apple M2", cpu_cores: 8, memory_gb: 8, os: "darwin", node: "v24" },
      plan: {
        steps: steps.map((s) => s.concurrent_calls),
        turns_per_call: 3,
        frame_ms: 20,
        providers: "fake",
      },
      thresholds: { max_failed_calls: 0, p95_over_baseline_ms: 250, event_loop_lag_p99_ms: 50 },
      steps: judged,
      capacity: { concurrent_calls: capacity, rule: "rule" },
      capacity_is_lower_bound: lowerBound,
    });
  };

  it("all steps passing: at least N, with the machine", () => {
    const r = report([step(1), step(5), step(10)]);
    expect(r.capacity_is_lower_bound).toBe(true);
    expect(capacityLine(r)).toBe(
      "Capacity: **at least 10** concurrent calls on Apple M2, 8 cores, 8 GB (fake providers). Every step passed, so this is a lower bound, not a measured ceiling.",
    );
    expect(renderCapacityMarkdown([r])).toContain("**at least 10**");
  });

  it("a failing step: the measured capacity, not a lower bound", () => {
    const r = report([step(1), step(5), step(10, { failed: 2, completed: 8 })]);
    expect(r.capacity_is_lower_bound).toBe(false);
    expect(capacityLine(r)).toBe(
      "Capacity: **5** concurrent calls on Apple M2, 8 cores, 8 GB (fake providers); the next step failed.",
    );
    expect(renderCapacityMarkdown([r])).not.toContain("at least");
  });
});

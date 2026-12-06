import { describe, expect, it } from "vitest";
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

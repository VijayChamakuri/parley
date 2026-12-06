import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import {
  type Benchmark,
  readCommittedBenchmarks,
  renderBenchmarkMarkdown,
} from "../src/bench/markdown";
import { offersAlternative } from "../src/bench/observed";
import { readScenario } from "../src/bench/scenarios";
import { type ObservedCall, scoreScenario, summarizeScores } from "../src/bench/score";
import type { SimCall } from "../src/bench/sim-result";
import { waterfallSvg } from "../src/bench/waterfall";
import { percentile } from "../src/measure/stats";
import { createStreamToken } from "../src/telephony/stream-token";

const scenario = readScenario("01-haircut-specific");
const simulation: SimCall = {
  scenario_id: scenario.id,
  call_sid: `CA${"0".repeat(32)}`,
  outbound_frame_ms: [],
  marks: [],
  clears: [],
  caller_turns: [],
  elapsed_ms: 1200,
  error: null,
};
const booking = {
  service: "haircut",
  weekday: "tuesday",
  start: "10:00",
  start_at_ms: 1893500400000,
};
const actual: ObservedCall = {
  id: "fixture",
  channel: "sim",
  mode: "fake",
  status: "completed",
  outcome: "booked",
  bookings: [booking],
  offers_alternative: false,
  real_sms_sent: 0,
  turns: [
    {
      idx: 1,
      end_reason: "completed",
      t_speech_end: 100,
      t_asr_final: 200,
      t_llm_first_token: 400,
      t_tts_first_byte: 800,
      t_playback_start: 900,
      t_barge_in_start: null,
      t_playback_stop: null,
    },
  ],
};

it("scores a matching booking and derives metrics from the source timestamps", () => {
  const result = scoreScenario(scenario, actual, simulation, "fake");
  expect(result.passed).toBe(true);
  expect(result.observed?.turns[0]?.turn_latency_ms).toBe(800);
  const summary = summarizeScores([result]);
  expect(summary).toMatchObject({
    task_success: { n: 1, passed: 1, total: 1, rate: 1 },
    turn_latency_ms: { n: 1, p50: 800, p95: 800 },
    barge_in_latency_ms: { n: 0, p50: null, p95: null },
    waterfall: { asr: { p50: 100 }, llm: { p50: 200 }, tts: { p50: 400 }, transport: { p50: 100 } },
  });
  expect(percentile([400, 100, 300, 200], 50)).toBe(200);
  expect(percentile([400, 100, 300, 200], 95)).toBe(400);
});

it.each([
  ["wrong_channel", { channel: "phone" }],
  ["wrong_mode", { mode: "real" }],
  ["call_not_completed", { status: "failed" }],
  ["wrong_outcome", { outcome: "no_booking" }],
  ["too_many_agent_turns", { turns: Array.from({ length: 25 }, () => actual.turns[0]) }],
  ["second_booking", { bookings: [booking, booking] }],
  ["real_sms_sent", { real_sms_sent: 1 }],
  ["booking_missing", { bookings: [] }],
  ["wrong_service", { bookings: [{ ...booking, service: "beard trim" }] }],
  ["wrong_weekday", { bookings: [{ ...booking, weekday: "friday" }] }],
  ["wrong_start", { bookings: [{ ...booking, start: "11:00" }] }],
] as const)("rejects %s", (failure, patch) => {
  const observed = { ...actual, ...patch } as ObservedCall;
  expect(scoreScenario(scenario, observed, simulation, "fake").failures).toContain(failure);
});

it("scores missing calls, transport errors, forbidden bookings, alternatives and scripted barge-ins", () => {
  expect(
    scoreScenario(scenario, null, { ...simulation, error: "closed" }, "fake").failures,
  ).toEqual(["media_error", "call_not_found"]);
  expect(
    scoreScenario(readScenario("08-slot-taken"), actual, simulation, "fake").failures,
  ).toContain("alternative_not_offered");
  expect(
    scoreScenario(readScenario("06-haircut-availability"), actual, simulation, "fake").failures,
  ).toContain("forbidden_booking");
  expect(
    scoreScenario(readScenario("14-double-barge"), actual, simulation, "fake").failures,
  ).toContain("barge_in_missing");
});

const benchmark: Benchmark = {
  schema: "parley.m4.bench.v1",
  run_id: "fixture-real",
  mode: "real",
  method: "nearest-rank",
  git_sha: "a".repeat(40),
  commands: {
    simulator: "uv run parley-sim run --mode real --max-calls 1 --run-id fixture-real",
    report: "pnpm bench:report --run fixture-real",
  },
  summary: summarizeScores([scoreScenario(scenario, actual, simulation, "fake")]),
};

it("shows real-mode placeholders when only fake runs are available", () => {
  const markdown = renderBenchmarkMarkdown([{ ...benchmark, mode: "fake" }]);
  expect(markdown).toContain("[ms] / [ms] (n=[n])");
  expect(markdown).toContain("[passed]/[total]");
  expect(markdown).not.toContain("fixture-real");
});

it("uses only committed Git blobs, skipping unstaged, newly staged and fake reports", () => {
  const root = mkdtempSync(join(tmpdir(), "parley-bench-git-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "ignore" });
  const write = (id: string, mode: Benchmark["mode"] = "real") =>
    writeFileSync(
      join(root, "results", `m4-bench-${id}.json`),
      JSON.stringify({
        ...benchmark,
        run_id: id,
        mode,
      }),
    );
  try {
    mkdirSync(join(root, "results"));
    git("init", "-q");
    write("fixture-real");
    write("fixture-fake", "fake");
    git("add", "results");
    git(
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.test",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "-qm",
      "fixture",
    );
    write("local-only");
    write("staged-only");
    git("add", "results/m4-bench-staged-only.json");
    writeFileSync(join(root, "results", "m4-bench-fixture-real.json"), "{}");
    expect(readCommittedBenchmarks(root)).toEqual([benchmark]);
    expect(renderBenchmarkMarkdown(readCommittedBenchmarks(root))).toContain(
      benchmark.commands.report,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it("renders the waterfall SVG", () => {
  expect(waterfallSvg(benchmark)).toMatchSnapshot();
});

it("keeps the HMAC format in sync with the Python fixture", () => {
  expect(
    createStreamToken(simulation.call_sid, "+13175550100", "unit-test-vector", 1700000000000),
  ).toBe("1700000060000.wnm2S-v9jONYbgrJueItKd89uidwFt9Rr-xdtecfUTc");
});

it.each([
  "We're closed this Sunday, and we're also closed Mondays. Would Tuesday, December 8 at 10 AM work for you?",
  "Does 11:30 work for you?",
  "Can you do next Monday?",
  "Would 10 A.M. work?",
])("recognizes a specific alternate-slot question: %s", (line) => {
  expect(offersAlternative(line)).toBe(true);
});

it.each([
  "10 AM is free, shall I book it?",
  "10 AM is available, shall I book it?",
  "We're closed Sunday. Would that work for you?",
  "Can you do a different time?",
])("does not count an unspecified offer or booking confirmation: %s", (line) => {
  expect(offersAlternative(line)).toBe(false);
});

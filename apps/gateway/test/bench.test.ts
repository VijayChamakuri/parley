import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  EMPTY_LATENCY_DETAILS,
  LOAD_MEASURES,
  LOAD_SCHEMA,
  loadReportSchema,
} from "@parley/shared";
import { expect, it } from "vitest";
import {
  type Benchmark,
  readCommittedBenchmarks,
  renderBenchmarkMarkdown,
} from "../src/bench/markdown";
import { type CallRow, offersAlternative, runProviders, ttsLabel } from "../src/bench/observed";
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

const summary = summarizeScores([scoreScenario(scenario, actual, simulation, "fake")]);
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
  summary: {
    turn_latency_ms: summary.turn_latency_ms,
    barge_in_latency_ms: summary.barge_in_latency_ms,
    waterfall: summary.waterfall,
    task_success: summary.task_success,
  },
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

it("reports measured stages and tool cohorts without counting a filler as model text", () => {
  const turn = actual.turns[0];
  if (!turn) throw new Error("missing turn fixture");
  const details = {
    t_end_of_turn: 225,
    t_llm_request: 250,
    t_llm_first_text: 600,
    t_tts_text_release: 700,
    tool_model_ms: null,
    tool_execution_ms: null,
  };
  const score = scoreScenario(
    scenario,
    {
      ...actual,
      turns: [
        { ...turn, latency_details: details },
        {
          ...turn,
          idx: 3,
          filler_spoken: true,
          latency_details: {
            ...details,
            t_tts_text_release: 500,
            tool_model_ms: 160,
            tool_execution_ms: 60,
          },
        },
      ],
    },
    simulation,
    "fake",
  );
  expect(score.observed?.turns.map((t) => t.tool_usage)).toEqual(["no-tool", "tool"]);
  const report = { ...benchmark, summary: summarizeScores([score]) };
  expect(report.summary).toMatchObject({
    waterfall_detail: {
      speech_to_eot: { n: 2, p50: 125 },
      eot_to_llm_request: { n: 2, p50: 25 },
      llm_request_to_text: { n: 2, p50: 350 },
      text_to_tts: { n: 1, p50: 100 },
      tts_synthesis: { n: 2, p50: 100 },
      tool_model: { n: 1, p50: 160 },
      tool_execution: { n: 1, p50: 60 },
      tool_total: { n: 1, p50: 220 },
    },
    turn_latency_by_tool: { tool: { n: 1 }, no_tool: { n: 1 } },
  });
  expect(renderBenchmarkMarkdown([report])).toContain("| Turn latency with tools | 800 ms |");
  expect(renderBenchmarkMarkdown([report])).toContain(
    "| First text to first TTS release | 100 ms |",
  );
  expect(waterfallSvg(report)).toContain("Tool and whole-turn bars start at zero");
  expect(waterfallSvg(report)).toContain("Speech end to turn decision");
  expect(waterfallSvg(report)).toContain("Total tool time");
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

it("labels each real run's TTS, inferring Cartesia for reports from before ADR 0007", () => {
  const legacy = { ...benchmark, mode: "real" as const, run_id: "real-03" };
  const aura = {
    ...benchmark,
    mode: "real" as const,
    run_id: "real-04",
    providers: {
      asr: ["deepgram"],
      llm: ["anthropic (m)"],
      tts: ["deepgram-aura (aura-2-thalia-en)"],
    },
  };
  const markdown = renderBenchmarkMarkdown([legacy, aura]);
  expect(markdown).toContain(
    "TTS: not recorded in this report. Cartesia was the only real TTS provider before ADR 0007, so this run used Cartesia.",
  );
  expect(markdown).toContain("TTS: deepgram-aura (aura-2-thalia-en).");
  expect(markdown).toContain("Runs with different TTS providers are separate baselines");
});

it("summarizes the distinct providers of a run's calls", () => {
  const row = (providers: CallRow["providers"]): CallRow => ({
    id: "c",
    provider_call_id: "s",
    outcome: null,
    channel: "sim",
    mode: "real",
    status: "completed",
    timezone: "UTC",
    real_sms_sent: 0,
    providers,
  });
  const aura = {
    asr: "deepgram",
    llm: "anthropic",
    llmModel: "m",
    tts: "deepgram-aura",
    ttsModel: "aura-2-thalia-en",
  };
  expect(ttsLabel(aura)).toBe("deepgram-aura (aura-2-thalia-en)");
  expect(ttsLabel({ tts: "cartesia" })).toBe("cartesia");
  expect(ttsLabel(null)).toBeNull();
  expect(runProviders([row(aura), row(aura), row(null)])).toEqual({
    asr: ["deepgram"],
    llm: ["anthropic (m)"],
    tts: ["deepgram-aura (aura-2-thalia-en)"],
  });
});

it("tags each turn's answer path and reports latency by path and the cache hit rate (ADR 0008)", () => {
  const turn = actual.turns[0];
  if (!turn) throw new Error("missing turn fixture");
  const base = {
    t_end_of_turn: 225,
    t_llm_request: 250,
    t_llm_first_text: 600,
    t_tts_text_release: 700,
    tool_model_ms: null,
    tool_execution_ms: null,
  };
  const usage = (read: number) => ({
    input_tokens: 100,
    cache_read_input_tokens: read,
    cache_creation_input_tokens: 0,
  });
  const score = scoreScenario(
    scenario,
    {
      ...actual,
      turns: [
        // Before ADR 0008: no path, no usage.
        { ...turn, latency_details: base },
        {
          ...turn,
          idx: 3,
          t_playback_start: 1100,
          latency_details: {
            ...base,
            tool_model_ms: 150,
            tool_execution_ms: 10,
            answer_path: "templated",
            llm_usage: [usage(300)],
          },
        },
        {
          ...turn,
          idx: 5,
          t_playback_start: 2100,
          latency_details: {
            ...base,
            tool_model_ms: 150,
            tool_execution_ms: 10,
            answer_path: "model",
            llm_usage: [usage(0), usage(300)],
          },
        },
      ],
    },
    simulation,
    "fake",
  );
  expect(score.observed?.turns.map((t) => [t.answer_path, t.path])).toEqual([
    [null, "no_tool"],
    ["templated", "templated"],
    ["model", "model_with_tool"],
  ]);
  const summary = summarizeScores([score]);
  expect(summary.turn_latency_by_path).toMatchObject({
    templated: { n: 1, p50: 1000 },
    model_with_tool: { n: 1, p50: 2000 },
    no_tool: { n: 1, p50: 800 },
  });
  expect(summary.cache).toEqual({
    requests: 3,
    requests_with_cache_read: 2,
    request_hit_rate: 2 / 3,
    input_tokens: 900,
    cache_read_input_tokens: 600,
    token_hit_rate: 600 / 900,
  });
  const report = { ...benchmark, summary };
  const markdown = renderBenchmarkMarkdown([report]);
  expect(markdown).toContain("| Turn latency, templated answer | 1000 ms | 1000 ms | — | 1 |");
  expect(markdown).toContain("| Turn latency, model answer after a tool | 2000 ms |");
  expect(markdown).toContain("| Turn latency, no tool | 800 ms |");
  expect(markdown).toContain(
    "| Prompt cache | — | — | 2 of 3 requests read from cache (67%), 67% of input tokens | 3 |",
  );
  const svg = waterfallSvg(report);
  expect(svg).toContain("Turn: templated answer");
  expect(svg).toContain("prompt cache: 2 of 3 requests read from cache (67%)");
});

it("reports no cache rate when no request reported usage, and renders old reports without the new rows", () => {
  const score = scoreScenario(scenario, actual, simulation, "fake");
  expect(summarizeScores([score]).cache).toMatchObject({
    requests: 0,
    request_hit_rate: null,
    token_hit_rate: null,
  });
  // `benchmark` predates ADR 0008: no path or cache fields.
  expect(benchmark.summary).not.toHaveProperty("turn_latency_by_path");
  const markdown = renderBenchmarkMarkdown([benchmark]);
  expect(markdown).not.toContain("templated");
  expect(markdown).not.toContain("Prompt cache");
  expect(waterfallSvg(benchmark)).not.toContain("prompt cache");
});

it("reports time to answer overall and by path from t_answer_audio (ADR 0009)", () => {
  const turn = actual.turns[0];
  if (!turn) throw new Error("missing turn fixture");
  const base = {
    t_end_of_turn: 225,
    t_llm_request: 250,
    t_llm_first_text: 600,
    t_tts_text_release: 700,
    tool_model_ms: null,
    tool_execution_ms: null,
  };
  const score = scoreScenario(
    scenario,
    {
      ...actual,
      turns: [
        // No tool: the answer is the first audio, so it equals turn latency.
        { ...turn, latency_details: { ...base, answer_path: "model", t_answer_audio: 900 } },
        // Templated after a filler: filler plays at 1100, the answer at 2600.
        {
          ...turn,
          idx: 3,
          filler_spoken: true,
          t_playback_start: 1100,
          latency_details: {
            ...base,
            tool_model_ms: 150,
            tool_execution_ms: 10,
            answer_path: "templated",
            t_answer_audio: 2600,
          },
        },
        // Model after a tool: "let me check" plays at 1000, the answer at 3100.
        {
          ...turn,
          idx: 5,
          t_playback_start: 1000,
          latency_details: {
            ...base,
            tool_model_ms: 150,
            tool_execution_ms: 10,
            answer_path: "model",
            t_answer_audio: 3100,
          },
        },
        // Before ADR 0009: no answer time.
        { ...turn, idx: 7, latency_details: base },
      ],
    },
    simulation,
    "fake",
  );
  expect(score.observed?.turns.map((t) => [t.turn_latency_ms, t.answer_latency_ms])).toEqual([
    [800, 800],
    [1000, 2500],
    [900, 3000],
    [800, null],
  ]);
  const summary = summarizeScores([score]);
  expect(summary.answer_latency_ms).toMatchObject({ n: 3, p50: 2500 });
  expect(summary.answer_latency_by_path).toMatchObject({
    templated: { n: 1, p50: 2500 },
    model_with_tool: { n: 1, p50: 3000 },
    no_tool: { n: 1, p50: 800 },
  });
  const report = { ...benchmark, summary };
  const markdown = renderBenchmarkMarkdown([report]);
  expect(markdown).toContain("| Time to answer | 2500 ms |");
  expect(markdown).toContain("| Time to answer, templated answer | 2500 ms |");
  expect(markdown).toContain("| Time to answer, no tool | 800 ms |");
  expect(waterfallSvg(report)).toContain("Time to answer");
  // Old reports render without the rows.
  expect(renderBenchmarkMarkdown([benchmark])).not.toContain("Time to answer");
  expect(waterfallSvg(benchmark)).not.toContain("Time to answer");
});

it("reports raw request timing, endpoint mix and the templated answer waterfall", () => {
  const timing = {
    t_request: 250,
    t_first_event: 260,
    t_first_text: null,
    t_tool_ready: 350,
    t_message_stop: 400,
    thinking_blocks: 1,
    output_tokens: 12,
    effort: "low",
  };
  const turn = actual.turns[0];
  if (!turn) throw new Error("missing turn fixture");
  const observed: ObservedCall = {
    ...actual,
    discarded_llm_timing: [{ ...timing, discarded: true }],
    turns: [
      {
        ...turn,
        filler_spoken: true,
        latency_details: {
          ...EMPTY_LATENCY_DETAILS,
          answer_path: "templated",
          eot_trigger: "continuation",
          eot_wait_ms: 30,
          t_end_of_turn: 230,
          t_answer_audio: 1100,
          t_answer_tts_release: 750,
          t_answer_tts_byte: 850,
          tool_execution_ms: 50,
          llm_timing: [timing],
        },
      },
    ],
  };
  const report = {
    ...benchmark,
    summary: summarizeScores([scoreScenario(scenario, observed, simulation, "fake")]),
  };
  expect(report.summary).toMatchObject({
    llm_ttft_ms: { n: 2, p95: 10 },
    llm_tool_ready_ms: { n: 2, p95: 100 },
    llm_output_tokens: { n: 2, p50: 12 },
    llm_requests_with_thinking: 2,
    speculative_discarded: 1,
    eot_by_trigger: {
      continuation: { count: 1, speech_to_eot: { p50: 130 }, final_to_eot: { p50: 30 } },
    },
    answer_waterfall: {
      templated: {
        first_model_round: { p50: 150 },
        tool_execution: { p50: 50 },
        filler_gate: { p50: 250 },
        answer_tts: { p50: 100 },
      },
    },
  });
  expect(renderBenchmarkMarkdown([report])).toContain("LLM output tokens | 12 | 12");
  expect(waterfallSvg(report)).toContain("templated · Answer synthesis");
  expect(renderBenchmarkMarkdown([benchmark])).not.toContain("LLM output tokens");
});

it("reports speculative head start only when measurements are present", () => {
  const turn = actual.turns[0];
  if (!turn) throw new Error("missing turn fixture");
  const score = scoreScenario(
    scenario,
    {
      ...actual,
      turns: [
        turn,
        ...[0, 70].map((headStart) => ({
          ...turn,
          latency_details: {
            ...EMPTY_LATENCY_DETAILS,
            speculative: "used" as const,
            speculative_head_start_ms: headStart,
          },
        })),
      ],
    },
    simulation,
    "fake",
  );
  const summary = summarizeScores([score]);
  expect(summary.speculative_head_start_ms).toMatchObject({ n: 2, p50: 0, p95: 70 });
  expect(renderBenchmarkMarkdown([{ ...benchmark, summary }])).toContain(
    "| Speculative request head start | 0 ms | 70 ms | — | 2 |",
  );

  const olderScore = scoreScenario(scenario, actual, simulation, "fake");
  expect(summarizeScores([olderScore])).not.toHaveProperty("speculative_head_start_ms");
  expect(renderBenchmarkMarkdown([benchmark])).not.toContain("Speculative request head start");
});

it("renders the pinned local start for new reports and retains the older date-only wording", () => {
  const dateOnly = { ...benchmark, calendar_date: "2026-12-09" };
  expect(renderBenchmarkMarkdown([dateOnly])).toContain("Calendar date pinned to 2026-12-09.");
  const timed = { ...dateOnly, calendar_time: "10:00" };
  expect(renderBenchmarkMarkdown([timed])).toContain(
    "Calendar date pinned to 2026-12-09 at 10:00 in the tenant’s time zone (gateway start).",
  );
});

it("leads with headline results, capacity, and newest real run first when load reports are passed", () => {
  const step = (calls: number, p95: number, passed = true) => ({
    concurrent_calls: calls,
    completed: calls,
    failed: 0,
    failure_reasons: {},
    turn_latency_ms: { n: calls * 3, p50: 428, p95 },
    event_loop_lag_p99_ms: 14.42,
    event_loop_lag_max_ms: 26.59,
    cpu_percent_mean: 58.4,
    cpu_percent_max: 98.8,
    rss_mb_max: 415.2,
    duration_ms: 28260,
    passed,
    failed_checks: passed ? [] : ["turn_latency_p95"],
  });
  const newer = {
    ...benchmark,
    run_id: "real-08",
    calendar_date: "2026-12-09",
    calendar_time: "10:00",
    providers: {
      asr: ["deepgram"],
      llm: ["anthropic (claude-haiku-5-5)"],
      tts: ["deepgram-aura (aura-2-thalia-en)"],
    },
  };
  const load = loadReportSchema.parse({
    schema: LOAD_SCHEMA,
    run_id: "load-m6",
    git_sha: "b".repeat(40),
    git_dirty: false,
    command: "pnpm load --run-id load-m6 --steps 1,150,200",
    created_at: "2026-12-06T23:39:06.668Z",
    measures: LOAD_MEASURES,
    machine: {
      cpu_model: "Apple M2",
      cpu_cores: 8,
      memory_gb: 8,
      os: "darwin 27.3.0",
      node: "v24.19.0",
    },
    plan: { steps: [1, 150, 200], turns_per_call: 3, frame_ms: 20, providers: "fake" },
    thresholds: { max_failed_calls: 0, p95_over_baseline_ms: 250, event_loop_lag_p99_ms: 50 },
    steps: [step(1, 459), step(150, 508), step(200, 936, false)],
    capacity: { concurrent_calls: 150, rule: "rule" },
    capacity_is_lower_bound: false,
  });
  const md = renderBenchmarkMarkdown([{ ...benchmark, run_id: "real-07" }, newer], [load]);
  expect(md).toContain("## Headline results");
  expect(md).toContain("| Turn latency (p95 at 150 calls) | 508 ms (`p95`, `n = 450` turns) |");
  expect(md).toContain(
    "ASR: deepgram. LLM: anthropic (claude-haiku-5-5). TTS: deepgram-aura (aura-2-thalia-en).",
  );
  expect(md.indexOf("## Headline results")).toBeLessThan(md.indexOf("## Capacity (load test)"));
  expect(md.indexOf("## Capacity (load test)")).toBeLessThan(
    md.indexOf("## Real run real-08 (recommended)"),
  );
  expect(md.indexOf("## Real run real-08 (recommended)")).toBeLessThan(
    md.indexOf("## Real run real-07"),
  );
});

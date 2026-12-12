import { execFileSync } from "node:child_process";
import {
  benchmarkRunIdSchema,
  calendarTimeSchema,
  EOT_REASONS,
  type LoadReport,
  providerModeSchema,
} from "@parley/shared";
import { z } from "zod";
import { renderCapacityMarkdown } from "./capacity-markdown";

const metric = z.object({
  n: z.number().int().nonnegative(),
  p50: z.number().nullable(),
  p95: z.number().nullable(),
  min: z.number().nullable().optional(),
  max: z.number().nullable().optional(),
});
export const DETAILED_WATERFALL_STAGES = [
  ["speech_to_eot", "Speech end to turn decision"],
  ["eot_to_llm_request", "Turn decision to LLM request"],
  ["llm_request_to_text", "LLM request to first text"],
  ["text_to_tts", "First text to first TTS release"],
  ["tts_synthesis", "TTS release to first audio"],
] as const;

export const TOOL_STAGES = [
  ["tool_model", "Tool model rounds"],
  ["tool_execution", "Tool execution"],
  ["tool_total", "Total tool time"],
] as const;

export const ANSWER_STAGES = [
  ["speech_to_eot", "Speech end to turn decision"],
  ["first_model_round", "First model round"],
  ["tool_execution", "Tool execution"],
  ["filler_gate", "Wait behind filler"],
  ["answer_tts", "Answer synthesis"],
] as const;

const count = z.number().int().nonnegative();
const answerStages = z.object({
  speech_to_eot: metric,
  first_model_round: metric,
  tool_execution: metric,
  filler_gate: metric,
  answer_tts: metric,
});

const benchmarkSchema = z.object({
  schema: z.literal("parley.m4.bench.v1"),
  run_id: benchmarkRunIdSchema,
  mode: providerModeSchema,
  git_sha: z.string().regex(/^[0-9a-f]{40,64}$/),
  commands: z.object({ simulator: z.string().min(1), report: z.string().min(1) }),
  method: z.literal("nearest-rank"),
  /** Pinned calendar date (ADR 0009 amendment); absent or null when the run used the real date. */
  calendar_date: z.string().nullable().optional(),
  calendar_time: calendarTimeSchema.nullable().optional(),
  /** Added with ADR 0007; absent from earlier reports. */
  providers: z
    .object({ asr: z.array(z.string()), llm: z.array(z.string()), tts: z.array(z.string()) })
    .optional(),
  summary: z.object({
    turn_latency_ms: metric,
    barge_in_latency_ms: metric,
    waterfall: z.object({ asr: metric, llm: metric, tts: metric, transport: metric }),
    waterfall_detail: z
      .object({
        speech_to_eot: metric,
        eot_to_llm_request: metric,
        llm_request_to_text: metric,
        text_to_tts: metric,
        tts_synthesis: metric,
        tool_model: metric,
        tool_execution: metric,
        tool_total: metric,
      })
      .optional(),
    turn_latency_by_tool: z.object({ tool: metric, no_tool: metric }).optional(),
    /** Added with ADR 0008; absent from earlier reports. */
    turn_latency_by_path: z
      .object({ templated: metric, model_with_tool: metric, no_tool: metric })
      .optional(),
    /** Added with ADR 0009; absent from earlier reports. */
    answer_latency_ms: metric.optional(),
    answer_latency_by_path: z
      .object({ templated: metric, model_with_tool: metric, no_tool: metric })
      .optional(),
    /** Added with ADR 0008; absent from earlier reports. */
    cache: z
      .object({
        requests: z.number().int().nonnegative(),
        requests_with_cache_read: z.number().int().nonnegative(),
        request_hit_rate: z.number().min(0).max(1).nullable(),
        input_tokens: z.number().int().nonnegative(),
        cache_read_input_tokens: z.number().int().nonnegative(),
        token_hit_rate: z.number().min(0).max(1).nullable(),
      })
      .optional(),
    llm_ttft_ms: metric.optional(),
    llm_first_text_ms: metric.optional(),
    llm_tool_ready_ms: metric.optional(),
    llm_output_tokens: metric.optional(),
    llm_requests_with_thinking: count.optional(),
    speculative_discarded: count.optional(),
    speculative_head_start_ms: metric.optional(),
    eot_by_trigger: z
      .record(z.enum(EOT_REASONS), z.object({ count, speech_to_eot: metric, final_to_eot: metric }))
      .optional(),
    answer_waterfall: z
      .object({
        templated: answerStages,
        model_with_tool: answerStages,
        no_tool: answerStages,
      })
      .optional(),
    task_success: z.object({
      n: z.number().int().nonnegative(),
      passed: z.number().int().nonnegative(),
      total: z.number().int().nonnegative(),
      rate: z.number().min(0).max(1).nullable(),
    }),
  }),
});

export type Benchmark = z.infer<typeof benchmarkSchema>;

export function readCommittedBenchmarks(root: string): Benchmark[] {
  const git = (args: string[]) =>
    execFileSync("git", args, {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  const paths = git(["ls-files", "--with-tree=HEAD", "-z", "--", "results/m4-bench-*.json"])
    .split("\0")
    .filter(Boolean);
  const reports = [];
  for (const path of paths) {
    let data: string;
    try {
      // ls-files includes staged additions and unstaged edits. Read the
      // actual committed blob so those cannot change the published metrics.
      data = git(["show", `HEAD:${path}`]);
    } catch (error) {
      if ((error as { status?: number }).status === 128) continue;
      throw error;
    }
    const report = benchmarkSchema.parse(JSON.parse(data));
    if (path !== `results/m4-bench-${report.run_id}.json`) {
      throw new Error(`Benchmark ID does not match its filename: ${path}`);
    }
    if (report.mode === "real") reports.push(report);
  }
  return reports;
}

export const PATHS = [
  ["templated", "Turn latency, templated answer"],
  ["model_with_tool", "Turn latency, model answer after a tool"],
  ["no_tool", "Turn latency, no tool"],
] as const;

const percent = (rate: number) => `${Math.round(rate * 100)}%`;

/** "k of n requests read from cache (x%), y% of input tokens", or a note when unreported. */
export function cacheLine(cache: NonNullable<Benchmark["summary"]["cache"]>): string {
  if (cache.request_hit_rate === null) return "no request reported token usage";
  const tokens =
    cache.token_hit_rate === null ? "" : `, ${percent(cache.token_hit_rate)} of input tokens`;
  return `${cache.requests_with_cache_read} of ${cache.requests} requests read from cache (${percent(cache.request_hit_rate)})${tokens}`;
}

export const WATERFALL_STAGES = [
  ["asr", "ASR finalization"],
  ["llm", "LLM first token"],
  ["tts", "TTS first byte"],
  ["transport", "Transport"],
] as const;

/** Reports from before ADR 0007 did not record providers; Cartesia was the only real TTS then. */
export function ttsLine(run: Benchmark): string {
  const tts = run.providers?.tts ?? [];
  if (tts.length) return `TTS: ${tts.join(", ")}.`;
  return "TTS: not recorded in this report. Cartesia was the only real TTS provider before ADR 0007, so this run used Cartesia.";
}

const time = (ms: number | null) => (ms === null ? "—" : `${ms} ms`);

function inlineCode(value: string): string {
  const safe = value.replaceAll("|", "&#124;").replace(/\r?\n/g, " ");
  const runs = safe.match(/`+/g)?.map((span) => span.length) ?? [];
  const fence = "`".repeat(1 + Math.max(0, ...runs));
  return `${fence} ${safe} ${fence}`;
}

export function renderBenchmarkMarkdown(
  reports: readonly Benchmark[],
  loads?: readonly LoadReport[],
): string {
  const lines = [
    "# Parley benchmarks",
    "",
    "<!-- Generated by pnpm bench:md from committed M4 reports. -->",
    "",
    "Real-mode runs replay committed synthetic speech through the phone media transport with real voice providers.",
    "Fake-mode success is a regression check. Its outputs are available as CI artifacts.",
    "",
    "Percentiles use nearest rank. Each n counts observations with the required timestamps, or scenarios for task success.",
    "Turn latency measures caller speech end to the first agent frame sent. Barge-in measures caller speech onset to playback stop.",
    "Each run names its TTS provider. Runs with different TTS providers are separate baselines: their TTS stages and turn latency are not comparable (ADR 0007).",
    reports.some((report) => report.calendar_time)
      ? "New runs pin the agent’s calendar date and the gateway’s local start time in the tenant’s time zone. The calendar advances with elapsed gateway time. Latency timestamps use the real clock. Earlier reports show the clock settings they recorded."
      : "Runs pin the calendar date the agent sees (PARLEY_CALENDAR_DATE, default the Wednesday 2026-12-09), so day words and closed days resolve the same in every run. Latency timestamps use the real clock. Runs before the ADR 0009 amendment used the real date.",
    "",
  ];
  const real = reports.filter((run) => run.mode === "real");
  if (loads !== undefined) {
    const headlines: string[] = [];
    const latestReal = real.at(-1);
    if (latestReal) {
      const ts = latestReal.summary.task_success;
      const providers = latestReal.providers
        ? `\`${latestReal.providers.asr.join(", ")}\` ASR, \`${latestReal.providers.llm.join(", ")}\`, \`${latestReal.providers.tts.join(", ")}\` TTS`
        : "real providers";
      const cal = latestReal.calendar_date
        ? `calendar pinned to \`${latestReal.calendar_date}\`${latestReal.calendar_time ? ` at \`${latestReal.calendar_time}\`` : ""}`
        : "calendar date unpinned";
      headlines.push(
        `| Task success | ${ts.passed}/${ts.total} (\`n = ${ts.n}\` scripted scenarios) | Real providers (${providers}); 1 call at a time replaying caller audio through the local phone simulator (not a live phone call); ${cal}; host hardware not recorded in report; baseline is passing all ${ts.total} scenarios | [m4-bench-${latestReal.run_id}.json](results/m4-bench-${latestReal.run_id}.json) |`,
      );
    }
    const latestLoad = loads.at(-1);
    if (latestLoad && latestLoad.capacity.concurrent_calls !== null) {
      const cap = latestLoad.capacity.concurrent_calls;
      const capStep = latestLoad.steps.find((s) => s.concurrent_calls === cap);
      const baseStep = latestLoad.steps.find((s) => s.concurrent_calls === 1);
      const failStep = latestLoad.steps.find((s) => !s.passed);
      if (capStep && baseStep) {
        const m = latestLoad.machine;
        const machine = `${m.cpu_model} (${m.cpu_cores} cores, ${m.memory_gb} GB, Node ${m.node})`;
        const src = `[m6-load-${latestLoad.run_id}.json](results/m6-load-${latestLoad.run_id}.json)`;
        const t = latestLoad.thresholds;
        const failNote = failStep
          ? `; ${failStep.concurrent_calls}-call step failed \`${failStep.failed_checks.join(", ")}\` (${time(failStep.turn_latency_ms.p95)}, \`n = ${failStep.turn_latency_ms.n}\`)`
          : "";
        headlines.push(
          `| Turn latency (p95 at ${cap} calls) | ${time(capStep.turn_latency_ms.p95)} (\`p95\`, \`n = ${capStep.turn_latency_ms.n}\` turns) | Deterministic ${latestLoad.plan.providers} ASR, LLM, and TTS on ${machine}, ${cap} concurrent simulated calls (${latestLoad.plan.turns_per_call} turns/call) over local phone transport; 1-call baseline p95 is ${time(baseStep.turn_latency_ms.p95)} (\`n = ${baseStep.turn_latency_ms.n}\`), pass threshold ≤ +${t.p95_over_baseline_ms} ms over baseline; gateway only | ${src} |`,
          `| Capacity | ${cap} concurrent simulated calls (${capStep.failed} of ${cap} failed) | Deterministic ${latestLoad.plan.providers} ASR, LLM, and TTS on ${machine}, stepped concurrency (\`${latestLoad.steps.map((s) => s.concurrent_calls).join(", ")}\`), ${latestLoad.plan.turns_per_call} turns/call (\`n = ${capStep.turn_latency_ms.n}\` at ${cap} calls); thresholds: ${t.max_failed_calls} failed, p95 ≤ +${t.p95_over_baseline_ms} ms over 1-call baseline (${time(baseStep.turn_latency_ms.p95)}, \`n = ${baseStep.turn_latency_ms.n}\`), event-loop lag p99 ≤ ${t.event_loop_lag_p99_ms} ms (measured ${capStep.event_loop_lag_p99_ms} ms)${failNote}; gateway only | ${src} |`,
        );
      }
    }
    if (headlines.length) {
      lines.push(
        "## Headline results",
        "",
        "| Metric | Value | Baseline and conditions | Source |",
        "| --- | --- | --- | --- |",
        ...headlines,
        "",
      );
    }
    lines.push(renderCapacityMarkdown(loads).trimEnd(), "");
  }
  if (!real.length) {
    lines.push(
      "| Mode | Turn p50 / p95 | Barge-in p50 / p95 | Task success | Commands |",
      "| --- | --- | --- | --- | --- |",
      "| Real | [ms] / [ms] (n=[n]) | [ms] / [ms] (n=[n]) | [passed]/[total] (n=[n]) | [commands] |",
      "",
    );
  }
  const ordered = [...real].reverse();
  for (const [index, run] of ordered.entries()) {
    const summary = run.summary;
    const commands = [run.commands.simulator, run.commands.report].map(inlineCode).join("<br>");
    const header = [
      "| Metric | p50 | p95 | Result | n | Commands |",
      "| --- | ---: | ---: | --- | ---: | --- |",
    ];
    const providers = [
      run.providers?.asr.length ? `ASR: ${run.providers.asr.join(", ")}.` : "",
      run.providers?.llm.length ? `LLM: ${run.providers.llm.join(", ")}.` : "",
      ttsLine(run),
    ]
      .filter(Boolean)
      .join(" ");
    lines.push(
      `## Real run ${run.run_id}${index === 0 && ordered.length > 1 ? " (recommended)" : ""}`,
      "",
      `Source commit \`${run.git_sha}\`. [Results JSON](results/m4-bench-${run.run_id}.json) and [latency waterfall](docs/bench/waterfall-${run.run_id}.svg).`,
      "",
      providers,
      "",
      "Conditions: 1 simulated call at a time (replayed caller audio over local phone transport, not a live phone call); host hardware not recorded in this report.",
      "",
      run.calendar_date
        ? `Calendar date pinned to ${run.calendar_date}${run.calendar_time ? ` at ${run.calendar_time} in the tenant’s time zone (gateway start)` : ""}.`
        : "Calendar date not pinned: the run used the real date.",
      "",
      ...header,
    );
    const latency = (label: string, m: z.infer<typeof metric>) =>
      `| ${label} | ${time(m.p50)} | ${time(m.p95)} | — | ${m.n} | ${commands} |`;
    lines.push(
      latency("Turn latency", summary.turn_latency_ms),
      latency("Barge-in latency", summary.barge_in_latency_ms),
      `| Task success | — | — | ${summary.task_success.passed}/${summary.task_success.total} | ${summary.task_success.n} | ${commands} |`,
    );
    for (const [key, label] of WATERFALL_STAGES) {
      const stage = summary.waterfall[key];
      lines.push(`| ${label} | ${time(stage.p50)} | — | — | ${stage.n} | ${commands} |`);
    }
    if (summary.turn_latency_by_tool) {
      lines.push(
        latency("Turn latency with tools", summary.turn_latency_by_tool.tool),
        latency("Turn latency without tools", summary.turn_latency_by_tool.no_tool),
      );
    }
    if (summary.turn_latency_by_path) {
      for (const [key, label] of PATHS)
        lines.push(latency(label, summary.turn_latency_by_path[key]));
    }
    if (summary.answer_latency_ms && summary.answer_latency_ms.n > 0) {
      lines.push(latency("Time to answer", summary.answer_latency_ms));
      if (summary.answer_latency_by_path) {
        for (const [key, label] of PATHS) {
          lines.push(
            latency(
              label.replace("Turn latency", "Time to answer"),
              summary.answer_latency_by_path[key],
            ),
          );
        }
      }
    }
    if (summary.cache) {
      lines.push(
        `| Prompt cache | — | — | ${cacheLine(summary.cache)} | ${summary.cache.requests} | ${commands} |`,
      );
    }
    if (summary.llm_ttft_ms) lines.push(latency("LLM request to first event", summary.llm_ttft_ms));
    if (summary.llm_first_text_ms)
      lines.push(latency("LLM request to first text delta", summary.llm_first_text_ms));
    if (summary.llm_tool_ready_ms)
      lines.push(latency("LLM request to complete tool block", summary.llm_tool_ready_ms));
    if (summary.llm_output_tokens) {
      const tokens = summary.llm_output_tokens;
      lines.push(
        `| LLM output tokens | ${tokens.p50 ?? "—"} | ${tokens.p95 ?? "—"} | — | ${tokens.n} | ${commands} |`,
      );
    }
    if (summary.llm_requests_with_thinking !== undefined) {
      lines.push(
        `| Requests with thinking blocks | — | — | ${summary.llm_requests_with_thinking} | — | ${commands} |`,
      );
    }
    if (summary.speculative_head_start_ms) {
      lines.push(latency("Speculative request head start", summary.speculative_head_start_ms));
    }
    if (summary.speculative_discarded !== undefined) {
      lines.push(
        `| Discarded speculative requests | — | — | ${summary.speculative_discarded} | — | ${commands} |`,
      );
    }
    if (summary.eot_by_trigger) {
      for (const reason of EOT_REASONS) {
        const trigger = summary.eot_by_trigger[reason];
        lines.push(
          `| End-of-turn decisions (${reason}) | — | — | ${trigger.count} | — | ${commands} |`,
          latency(`Speech end to turn decision (${reason})`, trigger.speech_to_eot),
          latency(`Last final to turn decision (${reason})`, trigger.final_to_eot),
        );
      }
    }
    if (summary.answer_waterfall) {
      const paths = summary.answer_waterfall;
      for (const [path] of PATHS) {
        for (const [key, label] of ANSWER_STAGES) {
          lines.push(latency(`Answer ${path.replaceAll("_", " ")} — ${label}`, paths[path][key]));
        }
      }
    }
    if (summary.waterfall_detail) {
      const detail = summary.waterfall_detail;
      for (const [key, label] of [...DETAILED_WATERFALL_STAGES, ...TOOL_STAGES]) {
        lines.push(latency(label, detail[key]));
      }
      lines.push(
        "",
        "Tool model time includes rounds that invoke tools. Tool execution is measured separately. These may overlap the response stages. Filler turns omit first text to TTS release because filler can precede model text.",
      );
    }
    lines.push("");
  }
  return lines.join("\n");
}

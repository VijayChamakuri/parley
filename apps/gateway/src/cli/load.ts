import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createWriteStream, writeFileSync } from "node:fs";
import { cpus, platform, release, tmpdir, totalmem } from "node:os";
import { basename, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";
import { createSql, loadRootEnv, requireDatabaseUrl, type Sql } from "@parley/db";
import {
  benchmarkRunIdSchema,
  DEFAULT_BENCH_CALENDAR_DATE,
  LOAD_MEASURES,
  LOAD_SCHEMA,
  LOAD_THRESHOLDS,
  type LoadReport,
  loadReportSchema,
} from "@parley/shared";
import { existingRunFiles, runFiles } from "../bench/run-files";
import { REPO_ROOT } from "../bench/scenarios";
import { CAPACITY_RULE, judge, type StepMeasure } from "../load/capacity";
import { PhoneCaller } from "../load/phone-caller";
import { percentile } from "../measure/stats";

// pnpm load --run-id RUN_ID [--steps 1,5,10,...] [--turns 3]
//
// Starts a PARLEY_BENCH gateway with fake providers (like pnpm bench), drives
// synthetic callers over the Twilio media protocol in real time, steps the
// concurrency up, and writes results/m6-load-RUN_ID.json. Capacity is the
// highest step that passes the thresholds fixed in ADR 0011. It measures the
// gateway with fake providers, not provider rate limits.

const DEFAULT_PORT = 18789;
const DEFAULT_STEPS = "1,5,10,20,40,60,80,100";
const GREETING_TIMEOUT_MS = 20_000;
const REPLY_TIMEOUT_MS = 20_000;

interface CallResult {
  callSid: string;
  failure: string | null;
}

function git(args: string[]): string {
  try {
    return execFileSync("git", args, { cwd: REPO_ROOT, encoding: "utf8" }).trim();
  } catch {
    return "";
  }
}

function machine(): LoadReport["machine"] {
  const cpu = cpus();
  return {
    cpu_model: cpu[0]?.model.trim() ?? "unknown",
    cpu_cores: cpu.length,
    memory_gb: Math.round((totalmem() / 1024 ** 3) * 10) / 10,
    os: `${platform()} ${release()}`,
    node: process.version,
  };
}

async function waitReady(base: string, gateway: ChildProcess): Promise<void> {
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    if (gateway.exitCode !== null) throw new Error("The load gateway exited during startup");
    try {
      const res = await fetch(`${base}/readyz`, { signal: AbortSignal.timeout(1000) });
      if (res.ok) return;
    } catch {
      // not listening yet
    }
    await sleep(500);
  }
  throw new Error("The load gateway did not become ready within 60 s");
}

interface RuntimeSample {
  event_loop_lag_p99_ms: number;
  event_loop_lag_max_ms: number;
  cpu_percent: number;
  rss_mb: number;
}

async function runtime(base: string): Promise<RuntimeSample | null> {
  try {
    const res = await fetch(`${base}/internal/runtime`, { signal: AbortSignal.timeout(2000) });
    return res.ok ? ((await res.json()) as RuntimeSample) : null;
  } catch {
    return null;
  }
}

/** One synthetic call: wait for the greeting, then `turns` caller turns, each answered. */
async function runCall(
  base: string,
  secret: string,
  calendarDate: string,
  turns: number,
): Promise<CallResult> {
  let caller: PhoneCaller;
  try {
    caller = await PhoneCaller.connect({
      baseUrl: base,
      secret,
      simulation: { mode: "fake" },
      calendarDate,
    });
  } catch {
    return { callSid: "", failure: "connect" };
  }
  const replies = () => caller.marks.filter((m) => m.endsWith("-reply")).length;
  try {
    const greeted = await caller.silenceUntil(
      () => caller.hasMark((m) => m.endsWith("-greeting")),
      GREETING_TIMEOUT_MS,
    );
    if (!greeted)
      return { callSid: caller.callSid, failure: caller.open ? "no_greeting" : "closed" };
    for (let t = 0; t < turns; t++) {
      const before = replies();
      await caller.speak(900, 700);
      const answered = await caller.silenceUntil(() => replies() > before, REPLY_TIMEOUT_MS);
      if (!answered)
        return { callSid: caller.callSid, failure: caller.open ? "no_reply" : "closed" };
    }
    const code = await caller.hangUp();
    return { callSid: caller.callSid, failure: code === 1000 || code === 1005 ? null : "hang_up" };
  } catch {
    return { callSid: caller.callSid, failure: "error" };
  } finally {
    caller.terminate();
  }
}

async function turnLatencies(sql: Sql, callSids: string[]): Promise<number[]> {
  if (callSids.length === 0) return [];
  const rows = await sql<{ ms: number }[]>`
    select (extract(epoch from t.t_playback_start - t.t_speech_end) * 1000)::int as ms
    from turns t join calls c on c.id = t.call_id and c.tenant_id = t.tenant_id
    where c.provider_call_id = any(${callSids}::text[]) and t.role = 'agent'
      and t.t_speech_end is not null and t.t_playback_start is not null`;
  return rows.map((r) => r.ms);
}

async function runStep(
  n: number,
  ctx: { base: string; secret: string; calendarDate: string; turns: number; sql: Sql },
): Promise<StepMeasure> {
  await runtime(ctx.base); // reset the gateway's counters for this step
  const samples: RuntimeSample[] = [];
  const sampler = setInterval(() => {
    void runtime(ctx.base).then((s) => {
      if (s) samples.push(s);
    });
  }, 1000);
  const startedAt = Date.now();
  // Spread call starts over one second so a step is not one burst of handshakes.
  const results = await Promise.all(
    Array.from({ length: n }, async (_, i) => {
      await sleep(Math.floor((i * 1000) / n));
      return runCall(ctx.base, ctx.secret, ctx.calendarDate, ctx.turns);
    }),
  );
  clearInterval(sampler);
  const last = await runtime(ctx.base);
  if (last) samples.push(last);
  const durationMs = Date.now() - startedAt;
  // Let the last calls' rows land before reading them.
  await sleep(1000);
  const latencies = await turnLatencies(ctx.sql, results.map((r) => r.callSid).filter(Boolean));
  const failureReasons: Record<string, number> = {};
  for (const r of results) {
    if (r.failure) failureReasons[r.failure] = (failureReasons[r.failure] ?? 0) + 1;
  }
  const failed = results.filter((r) => r.failure).length;
  const cpu = samples.map((s) => s.cpu_percent);
  const round = (v: number) => Math.round(v * 10) / 10;
  return {
    concurrent_calls: n,
    completed: n - failed,
    failed,
    failure_reasons: failureReasons,
    turn_latency_ms: {
      n: latencies.length,
      p50: percentile(latencies, 50),
      p95: percentile(latencies, 95),
    },
    event_loop_lag_p99_ms: Math.max(0, ...samples.map((s) => s.event_loop_lag_p99_ms)),
    event_loop_lag_max_ms: Math.max(0, ...samples.map((s) => s.event_loop_lag_max_ms)),
    cpu_percent_mean: cpu.length ? round(cpu.reduce((a, b) => a + b, 0) / cpu.length) : 0,
    cpu_percent_max: Math.max(0, ...cpu),
    rss_mb_max: Math.max(0, ...samples.map((s) => s.rss_mb)),
    duration_ms: durationMs,
  };
}

async function load(): Promise<number> {
  loadRootEnv();
  const { values } = parseArgs({
    options: {
      "run-id": { type: "string" },
      steps: { type: "string", default: DEFAULT_STEPS },
      turns: { type: "string", default: "3" },
      "calendar-date": { type: "string" },
      port: { type: "string", default: String(DEFAULT_PORT) },
    },
  });
  const runId = benchmarkRunIdSchema.parse(values["run-id"]);
  // Stop before starting anything when the run id is taken.
  const taken = existingRunFiles(REPO_ROOT, "load", runId);
  if (taken.length > 0) {
    console.error(
      `Run id ${runId} already has results (${taken.map((p) => basename(p)).join(", ")}). Choose a new --run-id; nothing was run.`,
    );
    return 1;
  }
  const steps = (values.steps ?? DEFAULT_STEPS).split(",").map((s) => Number(s.trim()));
  if (
    steps.length === 0 ||
    steps[0] !== 1 ||
    steps.some((s, i) => !Number.isInteger(s) || s < 1 || (i > 0 && s <= (steps[i - 1] ?? 0)))
  ) {
    throw new Error("--steps must be increasing whole numbers starting at 1 (the baseline)");
  }
  const turns = Number(values.turns);
  if (!Number.isInteger(turns) || turns < 1 || turns > 10)
    throw new Error("--turns must be 1 to 10");
  const port = Number(values.port);
  const calendarDate = values["calendar-date"] || DEFAULT_BENCH_CALENDAR_DATE;
  const secret = process.env.TWILIO_STREAM_TOKEN_SECRET || randomBytes(32).toString("hex");
  const base = `http://127.0.0.1:${port}`;
  const maxStep = steps.at(-1) ?? 1;
  console.log(
    `pnpm load: run ${runId}, steps ${steps.join(", ")}, ${turns} turns per call, fake providers, gateway port ${port}`,
  );

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PARLEY_PROVIDERS: "fake",
    PARLEY_SMS: "fake",
    PARLEY_BENCH: "true",
    PARLEY_CALENDAR_DATE: calendarDate,
    GATEWAY_PORT: String(port),
    TWILIO_STREAM_TOKEN_SECRET: secret,
    // The cap must not decide the result: it sits above the largest step.
    MAX_CONCURRENT_CALLS: String(maxStep + 10),
    LOG_LEVEL: "warn",
    OTEL_ENABLED: "false",
    RETENTION_SCHEDULE: "false",
  };
  const logPath = join(tmpdir(), `parley-load-gateway-${runId}.log`);
  const log = createWriteStream(logPath);
  const gateway = spawn("pnpm", ["--filter", "@parley/gateway", "start"], {
    cwd: REPO_ROOT,
    env,
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  gateway.stdout?.pipe(log);
  gateway.stderr?.pipe(log);
  const stopGateway = () => {
    if (gateway.pid && gateway.exitCode === null) {
      try {
        process.kill(-gateway.pid, "SIGKILL");
      } catch {
        // already gone
      }
    }
  };
  process.once("SIGINT", () => {
    stopGateway();
    process.exit(130);
  });

  const sql = createSql(requireDatabaseUrl(), { max: 2 });
  try {
    await waitReady(base, gateway);
    const measured: StepMeasure[] = [];
    for (const n of steps) {
      const step = await runStep(n, { base, secret, calendarDate, turns, sql });
      measured.push(step);
      const { steps: judged } = judge(measured);
      const last = judged.at(-1);
      console.log(
        `  ${String(n).padStart(4)} calls: ${step.completed} completed, ${step.failed} failed, ` +
          `turn p50 ${step.turn_latency_ms.p50 ?? "-"} ms p95 ${step.turn_latency_ms.p95 ?? "-"} ms, ` +
          `loop lag p99 ${step.event_loop_lag_p99_ms} ms, cpu ${step.cpu_percent_mean}%, rss ${step.rss_mb_max} MB` +
          (last?.passed ? "" : ` -> fails ${last?.failed_checks.join(", ")}`),
      );
      // Past the first failing step the answer is known; stop adding load.
      if (!last?.passed) break;
    }
    const { steps: judged, capacity, lowerBound } = judge(measured);
    const report: LoadReport = loadReportSchema.parse({
      schema: LOAD_SCHEMA,
      run_id: runId,
      git_sha: git(["rev-parse", "HEAD"]),
      git_dirty: git(["status", "--porcelain", "--untracked-files=no"]) !== "",
      command: `pnpm load ${process.argv.slice(2).join(" ")}`.trim(),
      created_at: new Date().toISOString(),
      measures: LOAD_MEASURES,
      machine: machine(),
      plan: { steps, turns_per_call: turns, frame_ms: 20, providers: "fake" },
      thresholds: {
        max_failed_calls: LOAD_THRESHOLDS.maxFailedCalls,
        p95_over_baseline_ms: LOAD_THRESHOLDS.p95OverBaselineMs,
        event_loop_lag_p99_ms: LOAD_THRESHOLDS.eventLoopLagP99Ms,
      },
      steps: judged,
      capacity: { concurrent_calls: capacity, rule: CAPACITY_RULE },
      capacity_is_lower_bound: lowerBound,
    });
    const [file] = runFiles(REPO_ROOT, "load", runId);
    if (!file) throw new Error("no results path");
    writeFileSync(file, `${JSON.stringify(report, null, 2)}\n`);
    console.log(`Wrote ${file}`);
    const machineName = `${report.machine.cpu_model} (${report.machine.cpu_cores} cores)`;
    console.log(
      lowerBound
        ? `Capacity: at least ${capacity} concurrent calls on ${machineName}, fake providers. Every step passed; add higher steps to find the limit.`
        : `Capacity: ${capacity ?? "none"} concurrent calls on ${machineName}, fake providers.`,
    );
    return 0;
  } catch (error) {
    console.error(`${(error as Error).message}. Gateway log: ${logPath}`);
    return 1;
  } finally {
    await sql.end({ timeout: 2 });
    stopGateway();
  }
}

process.exitCode = await load();

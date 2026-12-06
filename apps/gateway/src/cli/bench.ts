import { type ChildProcess, spawn } from "node:child_process";
import { createWriteStream } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";
import { loadRootEnv } from "@parley/db";
import { benchmarkRunIdSchema, providerModeSchema } from "@parley/shared";
import { runCalendarDate } from "../bench/calendar";
import { existingRunFiles } from "../bench/run-files";
import { REPO_ROOT } from "../bench/scenarios";
import { benchStreamSecret } from "../bench/stream-secret";

// pnpm bench: one scored simulator run end to end. Starts a bench gateway
// (PARLEY_BENCH=true, the pinned calendar date) on its own port, replays the
// scenarios, scores them with bench:report, and stops the gateway.

const DEFAULT_PORT = 18788;

function exitCode(child: ChildProcess): Promise<number> {
  return new Promise((resolve) => child.once("exit", (code) => resolve(code ?? 1)));
}

async function waitReady(port: number, gateway: ChildProcess): Promise<void> {
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    if (gateway.exitCode !== null) throw new Error("The bench gateway exited during startup");
    try {
      const res = await fetch(`http://127.0.0.1:${port}/readyz`, {
        signal: AbortSignal.timeout(1000),
      });
      if (res.ok) return;
    } catch {
      // not listening yet
    }
    await sleep(500);
  }
  throw new Error("The bench gateway did not become ready within 60 s");
}

async function bench(): Promise<number> {
  loadRootEnv();
  const { values } = parseArgs({
    options: {
      "run-id": { type: "string" },
      mode: { type: "string", default: "fake" },
      scenarios: { type: "string", default: "all" },
      "max-calls": { type: "string" },
      "calendar-date": { type: "string" },
      port: { type: "string", default: String(DEFAULT_PORT) },
    },
  });
  const runId = benchmarkRunIdSchema.parse(values["run-id"]);
  // Stop before starting anything: the simulator would refuse this run id,
  // and bench:report would then score the old file (M6).
  const taken = existingRunFiles(REPO_ROOT, "bench", runId);
  if (taken.length > 0) {
    console.error(
      `Run id ${runId} already has results (${taken.map((p) => basename(p)).join(", ")}). Choose a new --run-id; nothing was run.`,
    );
    return 1;
  }
  const mode = providerModeSchema.parse(values.mode);
  const port = Number(values.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("--port must be a port");
  const calendarDate = runCalendarDate(values["calendar-date"], process.env);
  const secret = benchStreamSecret(process.env);
  console.log(
    `pnpm bench: run ${runId}, mode ${mode}, calendar date ${calendarDate ?? "today (not pinned)"}, gateway port ${port}`,
  );

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PARLEY_PROVIDERS: mode,
    PARLEY_BENCH: "true",
    GATEWAY_PORT: String(port),
    TWILIO_STREAM_TOKEN_SECRET: secret,
  };
  if (calendarDate) env.PARLEY_CALENDAR_DATE = calendarDate;
  else delete env.PARLEY_CALENDAR_DATE;

  const logPath = join(tmpdir(), `parley-bench-gateway-${runId}.log`);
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
        process.kill(-gateway.pid, "SIGTERM");
      } catch {
        // already gone
      }
    }
  };
  process.once("SIGINT", () => {
    stopGateway();
    process.exit(130);
  });

  try {
    await waitReady(port, gateway);
    const simArgs = ["run", "--locked", "parley-sim", "run", "--mode", mode];
    simArgs.push("--scenarios", values.scenarios ?? "all", "--run-id", runId);
    if (values["max-calls"]) simArgs.push("--max-calls", values["max-calls"]);
    simArgs.push("--calendar-date", calendarDate ?? "today");
    const sim = spawn("uv", simArgs, {
      cwd: join(REPO_ROOT, "sim"),
      env: { ...env, PARLEY_GATEWAY_URL: `http://127.0.0.1:${port}` },
      stdio: "inherit",
    });
    const simStatus = await exitCode(sim);
    const report = spawn("pnpm", ["bench:report", "--run", runId], {
      cwd: REPO_ROOT,
      env,
      stdio: "inherit",
    });
    const reportStatus = await exitCode(report);
    if (simStatus !== 0 || reportStatus !== 0) console.log(`Gateway log: ${logPath}`);
    return simStatus || reportStatus;
  } catch (error) {
    console.error(`${(error as Error).message}. Gateway log: ${logPath}`);
    return 1;
  } finally {
    stopGateway();
    await Promise.race([exitCode(gateway), sleep(5000)]);
  }
}

process.exitCode = await bench();

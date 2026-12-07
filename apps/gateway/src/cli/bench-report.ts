import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";
import { createSql, loadRootEnv, requireDatabaseUrl } from "@parley/db";
import { benchmarkRunIdSchema } from "@parley/shared";
import { readCallRows, readObserved, runProviders } from "../bench/observed";
import { REPO_ROOT, readScenario } from "../bench/scenarios";
import { scoreScenario, summarizeScores } from "../bench/score";
import { simResultSchema } from "../bench/sim-result";

async function report() {
  const { values } = parseArgs({ options: { run: { type: "string" } } });
  const run = benchmarkRunIdSchema.safeParse(values.run);
  if (!run.success) throw new Error("Provide --run RUN_ID");
  const file = join(REPO_ROOT, "results", `m4-sim-${run.data}.json`);
  const sim = simResultSchema.parse(JSON.parse(readFileSync(file, "utf8")));
  if (sim.run_id !== run.data) throw new Error("Simulation run ID does not match the filename");
  const scenarios = sim.scenario_ids.map(readScenario);
  loadRootEnv();

  const sql = createSql(requireDatabaseUrl(), { max: 2 });
  try {
    const sids = sim.calls.map((call) => call.call_sid);
    const waitFor = sim.calls.filter((call) => !call.error).map((call) => call.call_sid);
    const deadline = Date.now() + 10_000;
    let rows = await readCallRows(sql, sids);
    while (
      waitFor.some(
        (sid) => !rows.some((row) => row.provider_call_id === sid && row.status !== "in_progress"),
      ) &&
      Date.now() < deadline
    ) {
      await sleep(100);
      rows = await readCallRows(sql, sids);
    }
    const observed = await readObserved(sql, rows);
    const results = scenarios.map((scenario, i) => {
      const call = sim.calls[i];
      if (!call) throw new Error("Missing call for scenario");
      return scoreScenario(scenario, observed.get(call.call_sid) ?? null, call, sim.mode);
    });
    const summary = summarizeScores(results);
    const out = {
      schema: "parley.m4.bench.v1",
      run_id: sim.run_id,
      mode: sim.mode,
      git_sha: sim.git_sha,
      report_git_sha: execFileSync("git", ["rev-parse", "HEAD"], {
        cwd: REPO_ROOT,
        encoding: "utf8",
      }).trim(),
      commands: {
        simulator: sim.command,
        report: `pnpm bench:report ${process.argv.slice(2).join(" ")}`,
      },
      method: "nearest-rank",
      calendar_date: sim.calendar_date ?? null,
      calendar_time: sim.calendar_time ?? null,
      // Which voice providers served the run: runs with different TTS are separate baselines (ADR 0007).
      providers: runProviders(rows),
      summary,
      scenarios: results,
    };
    const destination = join(REPO_ROOT, "results", `m4-bench-${sim.run_id}.json`);
    writeFileSync(destination, `${JSON.stringify(out, null, 2)}\n`);
    console.log(`Wrote ${destination}`);
    console.log(
      `${summary.task_success.passed}/${summary.task_success.total} scenarios passed (${sim.mode}), calendar date ${sim.calendar_date ?? "not pinned"}`,
    );
    for (const result of results) {
      if (!result.passed) console.log(`${result.scenario_id}: ${result.failures.join(", ")}`);
    }
    return results.every((result) => result.passed);
  } finally {
    await sql.end({ timeout: 2 });
  }
}

try {
  if (!(await report())) process.exitCode = 1;
} catch (error) {
  console.error((error as Error).message);
  process.exitCode = 1;
}

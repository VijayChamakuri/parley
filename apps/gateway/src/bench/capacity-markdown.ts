import { execFileSync } from "node:child_process";
import { type LoadReport, loadReportSchema } from "@parley/shared";

// The capacity section of BENCHMARKS.md (M6, ADR 0011), generated from
// committed results/m6-load-*.json only. Until one is committed it shows a
// placeholder: no capacity number is ever typed by hand.

/** Committed load reports, read from HEAD's blobs (not the working tree). */
export function readCommittedLoadReports(root: string): LoadReport[] {
  const git = (args: string[]) =>
    execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  const paths = git(["ls-files", "--with-tree=HEAD", "-z", "--", "results/m6-load-*.json"])
    .split("\0")
    .filter(Boolean);
  const reports: LoadReport[] = [];
  for (const path of paths) {
    let data: string;
    try {
      data = git(["show", `HEAD:${path}`]);
    } catch {
      continue;
    }
    const report = loadReportSchema.parse(JSON.parse(data));
    if (path !== `results/m6-load-${report.run_id}.json`) {
      throw new Error(`Load report ID does not match its filename: ${path}`);
    }
    reports.push(report);
  }
  return reports;
}

const ms = (v: number | null) => (v === null ? "—" : `${v} ms`);

const machineOf = (r: LoadReport) =>
  `${r.machine.cpu_model}, ${r.machine.cpu_cores} cores, ${r.machine.memory_gb} GB`;

/**
 * The capacity sentence. When every step passed, the plan ran out first, so
 * the number is a lower bound: "at least N".
 */
export function capacityLine(r: LoadReport): string {
  const n = r.capacity.concurrent_calls;
  if (n === null)
    return `Capacity: none: the 1-call step failed on ${machineOf(r)} (fake providers).`;
  return r.capacity_is_lower_bound
    ? `Capacity: **at least ${n}** concurrent calls on ${machineOf(r)} (fake providers). Every step passed, so this is a lower bound, not a measured ceiling.`
    : `Capacity: **${n}** concurrent calls on ${machineOf(r)} (fake providers); the next step failed.`;
}

export function renderCapacityMarkdown(reports: readonly LoadReport[]): string {
  const lines = [
    "## Capacity (load test)",
    "",
    "`pnpm load` drives synthetic callers over the local Twilio media protocol against one gateway with fake ASR, LLM and TTS, stepping concurrency up. It measures the gateway itself, not provider rate limits, provider latency, network or real telephony. Capacity is the highest step that passes the thresholds fixed in ADR 0011 before any run: no failed call, turn latency p95 at most 250 ms above the 1-call step, and event-loop lag p99 at most 50 ms.",
    "",
  ];
  if (reports.length === 0) {
    lines.push(
      "| Machine | Capacity | Command |",
      "| --- | --- | --- |",
      "| [machine] | [concurrent calls] | [command] |",
      "",
    );
    return lines.join("\n");
  }
  for (const r of reports) {
    lines.push(
      `### Load run ${r.run_id}`,
      "",
      `Source commit \`${r.git_sha}\`${r.git_dirty ? " (with uncommitted changes)" : ""}. [Results JSON](results/m6-load-${r.run_id}.json).`,
      "",
      `Machine: ${r.machine.cpu_model}, ${r.machine.cpu_cores} cores, ${r.machine.memory_gb} GB, ${r.machine.os}, Node ${r.machine.node}.`,
      "",
      `Providers: ${r.plan.providers} ASR, LLM and TTS; ${r.plan.turns_per_call} turns per call.`,
      "",
      `${capacityLine(r)} Command: \`${r.command}\`.`,
      "",
      "| Calls | Completed | Failed | Turn p50 | Turn p95 | Turns (n) | Loop lag p99 | CPU mean | RSS max | Passed |",
      "| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |",
      ...r.steps.map(
        (s) =>
          `| ${s.concurrent_calls} | ${s.completed} | ${s.failed} | ${ms(s.turn_latency_ms.p50)} | ${ms(s.turn_latency_ms.p95)} | ${s.turn_latency_ms.n} | ${s.event_loop_lag_p99_ms} ms | ${s.cpu_percent_mean}% | ${s.rss_mb_max} MB | ${s.passed ? "yes" : `no (${s.failed_checks.join(", ")})`} |`,
      ),
      "",
    );
  }
  return lines.join("\n");
}

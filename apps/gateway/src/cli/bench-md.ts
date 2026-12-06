import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { readCommittedLoadReports, renderCapacityMarkdown } from "../bench/capacity-markdown";
import { readCommittedBenchmarks, renderBenchmarkMarkdown } from "../bench/markdown";
import { REPO_ROOT } from "../bench/scenarios";
import { waterfallSvg } from "../bench/waterfall";

const runs = readCommittedBenchmarks(REPO_ROOT);
const docs = join(REPO_ROOT, "docs", "bench");
mkdirSync(docs, { recursive: true });
for (const run of runs) {
  writeFileSync(join(docs, `waterfall-${run.run_id}.svg`), waterfallSvg(run));
}
const loads = readCommittedLoadReports(REPO_ROOT);
writeFileSync(
  join(REPO_ROOT, "BENCHMARKS.md"),
  `${renderBenchmarkMarkdown(runs)}\n${renderCapacityMarkdown(loads)}`,
);
console.log(
  `Generated BENCHMARKS.md from ${runs.length} committed real-mode reports and ${loads.length} load reports`,
);

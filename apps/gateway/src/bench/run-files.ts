import { existsSync } from "node:fs";
import { join } from "node:path";

/** Result files a run id would write; a run id that has any of them is taken. */
export function runFiles(root: string, kind: "bench" | "load", runId: string): string[] {
  const dir = join(root, "results");
  return kind === "bench"
    ? [join(dir, `m4-sim-${runId}.json`), join(dir, `m4-bench-${runId}.json`)]
    : [join(dir, `m6-load-${runId}.json`)];
}

/** The result files of this run id that already exist. */
export function existingRunFiles(root: string, kind: "bench" | "load", runId: string): string[] {
  return runFiles(root, kind, runId).filter((path) => existsSync(path));
}

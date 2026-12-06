import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { existingRunFiles } from "../src/bench/run-files";
import { REPO_ROOT } from "../src/bench/scenarios";

// M6: a taken run id stops pnpm bench (and pnpm load) before anything runs.

const cli = (name: string) => fileURLToPath(new URL(`../src/cli/${name}.ts`, import.meta.url));

it.each([
  ["bench", "m4-sim"],
  ["bench", "m4-bench"],
  ["load", "m6-load"],
] as const)("pnpm %s refuses a run id whose %s file exists, and runs nothing", (kind, prefix) => {
  const runId = `taken-${randomBytes(4).toString("hex")}`;
  const file = join(REPO_ROOT, "results", `${prefix}-${runId}.json`);
  writeFileSync(file, "{}");
  try {
    expect(existingRunFiles(REPO_ROOT, kind, runId)).toEqual([file]);
    const run = spawnSync("npx", ["tsx", cli(kind), "--run-id", runId], {
      cwd: REPO_ROOT,
      encoding: "utf8",
      timeout: 60_000,
    });
    const out = run.stdout + run.stderr;
    expect(run.status).toBe(1);
    expect(out).toContain(`Run id ${runId} already has results`);
    // Nothing started: no gateway banner, no simulator, no report.
    expect(out).not.toMatch(/gateway port|bench:report|parley-sim|Wrote /);
  } finally {
    rmSync(file, { force: true });
  }
});

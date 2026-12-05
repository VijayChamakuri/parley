import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { createSql, loadRootEnv, requireDatabaseUrl } from "@parley/db";
import { collectM1Results, type ModeFilter, writeM1Results } from "../measure/m1";

// pnpm measure:m1 [--mode real|fake|all] [--since ISO_TIME] [--out-dir DIR]
// Reads agent turns from browser sessions and writes a results JSON file.

loadRootEnv();

const { values } = parseArgs({
  options: {
    mode: { type: "string", default: "real" },
    since: { type: "string" },
    "out-dir": { type: "string" },
  },
});

const mode = values.mode as ModeFilter;
if (!["real", "fake", "all"].includes(mode)) {
  console.error("--mode must be real, fake or all");
  process.exit(2);
}
const since = values.since ? new Date(values.since) : undefined;
if (since && Number.isNaN(since.getTime())) {
  console.error("--since must be an ISO date or time");
  process.exit(2);
}
const outDir = values["out-dir"] ?? fileURLToPath(new URL("../../../../results", import.meta.url));
const args = process.argv.slice(2).join(" ");
const command = `pnpm measure:m1${args ? ` ${args}` : ""}`;

const sql = createSql(requireDatabaseUrl(), { max: 1 });
try {
  const results = await collectM1Results(sql, { mode, since, command });
  if (results.summary.agent_turns === 0) {
    console.error(
      `No agent turns found for browser calls with provider mode "${mode}". Nothing written.`,
    );
    process.exitCode = 1;
  } else {
    const path = writeM1Results(outDir, results);
    const s = results.summary;
    console.log(`Wrote ${path}`);
    console.log(
      `${s.agent_turns} agent turns in ${s.calls} calls; turn latency n=${s.turn_latency_ms.n}, barge-ins n=${s.barge_in_latency_ms.n}.`,
    );
  }
} finally {
  await sql.end();
}

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { type Scenario, scenarioIdSchema, scenarioSchema } from "@parley/shared";

export const REPO_ROOT = fileURLToPath(new URL("../../../..", import.meta.url));
const SCENARIOS_DIR = join(REPO_ROOT, "sim", "scenarios");

export function readScenario(id: string): Scenario {
  const valid = scenarioIdSchema.parse(id);
  const scenario = scenarioSchema.parse(
    JSON.parse(readFileSync(join(SCENARIOS_DIR, `${valid}.json`), "utf8")),
  );
  if (scenario.id !== valid) throw new Error(`Scenario ID does not match its filename: ${valid}`);
  return scenario;
}

export function listScenarios(): Scenario[] {
  return readdirSync(SCENARIOS_DIR)
    .filter((name) => name.endsWith(".json") && name !== "schema.json")
    .sort()
    .map((name) => readScenario(name.slice(0, -5)));
}

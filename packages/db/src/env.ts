import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

/**
 * Load the repo-root .env into process.env if it exists. Variables already set
 * in the environment win, so CI and shell overrides keep working.
 */
export function loadRootEnv(): void {
  const path = fileURLToPath(new URL("../../../.env", import.meta.url));
  if (existsSync(path)) process.loadEnvFile(path);
}

/** Read DATABASE_URL or exit with a message that names the variable but never prints values. */
export function requireDatabaseUrl(env: NodeJS.ProcessEnv = process.env): string {
  const url = env.DATABASE_URL;
  if (!url) {
    throw new Error(
      "Missing required environment variable DATABASE_URL. Copy .env.example to .env at the repo root.",
    );
  }
  return url;
}

import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

// Load the repo-root .env (DATABASE_URL for the readyz test). Shell env wins.
const rootEnv = fileURLToPath(new URL("../../.env", import.meta.url));
if (existsSync(rootEnv)) process.loadEnvFile(rootEnv);

// Tests never call paid providers, even on a machine whose .env has real keys.
process.env.PARLEY_PROVIDERS = "fake";
process.env.PARLEY_SMS = "fake";
for (const name of [
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_MODEL",
  "DEEPGRAM_API_KEY",
  "CARTESIA_API_KEY",
  "CARTESIA_VOICE_ID",
  "TWILIO_ACCOUNT_SID",
  "TWILIO_AUTH_TOKEN",
  "TWILIO_PHONE_NUMBER",
]) {
  delete process.env[name];
}

export default defineConfig({
  test: {
    testTimeout: 15_000,
  },
});

import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

// Load the repo-root .env (DATABASE_URL for the readyz test). Shell env wins.
const rootEnv = fileURLToPath(new URL("../../.env", import.meta.url));
if (existsSync(rootEnv)) process.loadEnvFile(rootEnv);

// Tests never call paid providers, even on a machine whose .env has real keys.
process.env.PARLEY_PROVIDERS = "fake";
process.env.PARLEY_SMS = "fake";
process.env.PARLEY_RECORDINGS = "local";
for (const name of [
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_MODEL",
  "DEEPGRAM_API_KEY",
  "CARTESIA_API_KEY",
  "CARTESIA_VOICE_ID",
  "TWILIO_ACCOUNT_SID",
  "TWILIO_AUTH_TOKEN",
  "TWILIO_PHONE_NUMBER",
  "TWILIO_STREAM_TOKEN_SECRET",
  "PUBLIC_BASE_URL",
  "S3_ENDPOINT",
  "S3_BUCKET",
  "S3_REGION",
  "S3_ACCESS_KEY_ID",
  "S3_SECRET_ACCESS_KEY",
]) {
  delete process.env[name];
}

export default defineConfig({
  test: {
    testTimeout: 15_000,
  },
});

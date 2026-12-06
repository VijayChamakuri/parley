import { randomBytes } from "node:crypto";

/**
 * The stream-token secret a bench run shares with its gateway and simulator:
 * TWILIO_STREAM_TOKEN_SECRET, or a fresh random one. An empty value
 * (TWILIO_STREAM_TOKEN_SECRET= in .env) counts as unset.
 */
export function benchStreamSecret(env: NodeJS.ProcessEnv): string {
  return env.TWILIO_STREAM_TOKEN_SECRET || randomBytes(32).toString("hex");
}

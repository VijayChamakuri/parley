import { describe, expect, it } from "vitest";

// vitest.config.ts strips provider keys so no test can reach a paid API.
describe("test environment", () => {
  it("runs with fake providers and no provider keys", () => {
    expect(process.env.PARLEY_PROVIDERS).toBe("fake");
    expect(process.env.PARLEY_SMS).toBe("fake");
    for (const name of [
      "ANTHROPIC_API_KEY",
      "DEEPGRAM_API_KEY",
      "CARTESIA_API_KEY",
      "CARTESIA_VOICE_ID",
      "ANTHROPIC_MODEL",
      "TWILIO_ACCOUNT_SID",
      "TWILIO_AUTH_TOKEN",
      "TWILIO_PHONE_NUMBER",
    ]) {
      expect(process.env[name], name).toBeUndefined();
    }
  });
});

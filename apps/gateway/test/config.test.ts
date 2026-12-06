import { describe, expect, it } from "vitest";
import { ConfigError, loadConfig } from "../src/config";

const DB = "postgres://parley:s3cret-value@localhost:5433/parley";

describe("config", () => {
  it("parses a minimal env with defaults", () => {
    expect(loadConfig({ DATABASE_URL_APP: DB })).toMatchObject({
      DATABASE_URL_APP: DB,
      GATEWAY_PORT: 8788,
      WEB_PORT: 3100,
      PARLEY_PROVIDERS: "fake",
      PARLEY_ENV: "development",
    });
  });

  it.each([
    ["unset", {}],
    ["empty", { DATABASE_URL_APP: "" }],
  ])("rejects a missing DATABASE_URL_APP (%s) and names it", (_label, env) => {
    expect(() => loadConfig(env)).toThrow(ConfigError);
    expect(() => loadConfig(env)).toThrow(/Missing required environment variable DATABASE_URL_APP/);
  });

  it("never prints values in errors", () => {
    let message = "";
    try {
      loadConfig({
        DATABASE_URL_APP: "mysql://root:s3cret-value@x/db",
        GATEWAY_PORT: "s3cret-value",
      });
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toMatch(/DATABASE_URL/);
    expect(message).toMatch(/GATEWAY_PORT/);
    expect(message).not.toContain("s3cret-value");
  });

  it("needs no provider keys in fake mode", () => {
    expect(loadConfig({ DATABASE_URL_APP: DB, PARLEY_PROVIDERS: "fake" }).PARLEY_PROVIDERS).toBe(
      "fake",
    );
  });

  it("names every missing provider variable in real mode, never the values", () => {
    let message = "";
    try {
      loadConfig({
        DATABASE_URL_APP: DB,
        PARLEY_PROVIDERS: "real",
        ANTHROPIC_API_KEY: "sk-ant-s3cret-value",
        CARTESIA_API_KEY: "",
      });
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigError);
      message = (error as Error).message;
    }
    for (const name of ["ANTHROPIC_MODEL", "DEEPGRAM_API_KEY"]) {
      expect(message).toContain(`Missing required environment variable ${name}`);
    }
    // The default voice is Deepgram Aura (ADR 0007): Cartesia keys are not required.
    expect(message).not.toMatch(/CARTESIA/);
    expect(message).not.toMatch(/ANTHROPIC_API_KEY/);
    expect(message).not.toContain("s3cret");
    expect(message).toContain("PARLEY_PROVIDERS=real");
  });

  it("names the missing Cartesia variables when TTS_PROVIDER=cartesia, never the values", () => {
    let message = "";
    try {
      loadConfig({
        DATABASE_URL_APP: DB,
        PARLEY_PROVIDERS: "real",
        TTS_PROVIDER: "cartesia",
        ANTHROPIC_API_KEY: "sk-ant-s3cret-value",
        ANTHROPIC_MODEL: "m",
        DEEPGRAM_API_KEY: "d",
        CARTESIA_API_KEY: "",
      });
    } catch (error) {
      message = (error as Error).message;
    }
    for (const name of ["CARTESIA_API_KEY", "CARTESIA_VOICE_ID"]) {
      expect(message).toContain(`Missing required environment variable ${name}`);
    }
    expect(message).toContain("TTS_PROVIDER=cartesia");
    expect(message).not.toContain("s3cret");
  });

  it("accepts real mode when all five variables are set", () => {
    const cfg = loadConfig({
      DATABASE_URL_APP: DB,
      PARLEY_PROVIDERS: "real",
      ANTHROPIC_API_KEY: "a",
      ANTHROPIC_MODEL: "b",
      DEEPGRAM_API_KEY: "c",
      CARTESIA_API_KEY: "d",
      CARTESIA_VOICE_ID: "e",
    });
    expect(cfg.PARLEY_PROVIDERS).toBe("real");
    expect(cfg.DEEPGRAM_MODEL).toBe("nova-3");
  });

  it("allows PARLEY_CALENDAR_DATE only with PARLEY_BENCH=true", () => {
    expect(loadConfig({ DATABASE_URL_APP: DB })).toMatchObject({ PARLEY_BENCH: false });
    expect(loadConfig({ DATABASE_URL_APP: DB }).PARLEY_CALENDAR_DATE).toBeUndefined();
    expect(() => loadConfig({ DATABASE_URL_APP: DB, PARLEY_CALENDAR_DATE: "2026-12-09" })).toThrow(
      /PARLEY_CALENDAR_DATE: is only allowed when PARLEY_BENCH=true/,
    );
    expect(
      loadConfig({ DATABASE_URL_APP: DB, PARLEY_BENCH: "true", PARLEY_CALENDAR_DATE: "2026-12-09" })
        .PARLEY_CALENDAR_DATE,
    ).toBe("2026-12-09");
    expect(() =>
      loadConfig({
        DATABASE_URL_APP: DB,
        PARLEY_BENCH: "true",
        PARLEY_CALENDAR_DATE: "2026-02-30",
      }),
    ).toThrow(/PARLEY_CALENDAR_DATE/);
  });

  it("parses ASR_INTERIM_RECOVERY as a boolean that defaults to true", () => {
    expect(loadConfig({ DATABASE_URL_APP: DB }).ASR_INTERIM_RECOVERY).toBe(true);
    expect(
      loadConfig({ DATABASE_URL_APP: DB, ASR_INTERIM_RECOVERY: "false" }).ASR_INTERIM_RECOVERY,
    ).toBe(false);
  });

  it("parses TEMPLATED_AVAILABILITY as a boolean that defaults to true", () => {
    expect(loadConfig({ DATABASE_URL_APP: DB }).TEMPLATED_AVAILABILITY).toBe(true);
    expect(
      loadConfig({ DATABASE_URL_APP: DB, TEMPLATED_AVAILABILITY: "false" }).TEMPLATED_AVAILABILITY,
    ).toBe(false);
    expect(
      loadConfig({ DATABASE_URL_APP: DB, TEMPLATED_AVAILABILITY: "true" }).TEMPLATED_AVAILABILITY,
    ).toBe(true);
    expect(() => loadConfig({ DATABASE_URL_APP: DB, TEMPLATED_AVAILABILITY: "maybe" })).toThrow(
      /TEMPLATED_AVAILABILITY/,
    );
  });

  it("parses END_OF_TURN_SILENCE_MS with a 500 ms default", () => {
    expect(loadConfig({ DATABASE_URL_APP: DB }).END_OF_TURN_SILENCE_MS).toBe(500);
    expect(
      loadConfig({ DATABASE_URL_APP: DB, END_OF_TURN_SILENCE_MS: "0" }).END_OF_TURN_SILENCE_MS,
    ).toBe(0);
    expect(() => loadConfig({ DATABASE_URL_APP: DB, END_OF_TURN_SILENCE_MS: "-5" })).toThrow(
      /END_OF_TURN_SILENCE_MS/,
    );
  });

  it("parses BARGE_IN_MIN_WORDS (default 2, 1 to 10)", () => {
    expect(loadConfig({ DATABASE_URL_APP: DB }).BARGE_IN_MIN_WORDS).toBe(2);
    expect(loadConfig({ DATABASE_URL_APP: DB, BARGE_IN_MIN_WORDS: "1" }).BARGE_IN_MIN_WORDS).toBe(
      1,
    );
    for (const bad of ["0", "11", "two"]) {
      expect(() => loadConfig({ DATABASE_URL_APP: DB, BARGE_IN_MIN_WORDS: bad })).toThrow(
        /Invalid environment variable BARGE_IN_MIN_WORDS/,
      );
    }
  });

  it("parses BARGE_IN_ONSET_WINDOW_MS (default 1500, 0 to 5000)", () => {
    expect(loadConfig({ DATABASE_URL_APP: DB }).BARGE_IN_ONSET_WINDOW_MS).toBe(1500);
    expect(() => loadConfig({ DATABASE_URL_APP: DB, BARGE_IN_ONSET_WINDOW_MS: "6000" })).toThrow(
      /BARGE_IN_ONSET_WINDOW_MS/,
    );
  });
});

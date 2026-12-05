import { describe, expect, it } from "vitest";
import { ConfigError, loadConfig } from "../src/config";

const DB = "postgres://parley:s3cret-value@localhost:5433/parley";

describe("config", () => {
  it("parses a minimal env with defaults", () => {
    expect(loadConfig({ DATABASE_URL: DB })).toMatchObject({
      DATABASE_URL: DB,
      GATEWAY_PORT: 8787,
      WEB_PORT: 3100,
      PARLEY_PROVIDERS: "fake",
      PARLEY_ENV: "development",
    });
  });

  it.each([
    ["unset", {}],
    ["empty", { DATABASE_URL: "" }],
  ])("rejects a missing DATABASE_URL (%s) and names it", (_label, env) => {
    expect(() => loadConfig(env)).toThrow(ConfigError);
    expect(() => loadConfig(env)).toThrow(/Missing required environment variable DATABASE_URL/);
  });

  it("never prints values in errors", () => {
    let message = "";
    try {
      loadConfig({ DATABASE_URL: "mysql://root:s3cret-value@x/db", GATEWAY_PORT: "s3cret-value" });
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toMatch(/DATABASE_URL/);
    expect(message).toMatch(/GATEWAY_PORT/);
    expect(message).not.toContain("s3cret-value");
  });
});

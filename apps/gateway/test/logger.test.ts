import { Writable } from "node:stream";
import { describe, expect, it } from "vitest";
import { createLogger, redactString } from "../src/logger";

function capture() {
  const lines: string[] = [];
  const stream = new Writable({
    write(chunk, _enc, cb) {
      lines.push(chunk.toString());
      cb();
    },
  });
  return { logger: createLogger("info", stream), lines };
}

describe("logger redaction", () => {
  it("censors sensitive keys at any depth", () => {
    const { logger, lines } = capture();
    logger.info(
      {
        apiKey: "abc",
        nested: { auth_token: "def", ok: "visible" },
        TWILIO_STREAM_TOKEN_SECRET: "stream-value",
        S3_ACCESS_KEY_ID: "s3-id",
        S3_SECRET_ACCESS_KEY: "s3-value",
      },
      "hello",
    );
    const out = lines.join("");
    expect(out).not.toContain('"abc"');
    expect(out).not.toContain('"def"');
    expect(out).not.toContain("stream-value");
    expect(out).not.toContain("s3-id");
    expect(out).not.toContain("s3-value");
    expect(out).toContain("visible");
  });

  it("masks token-like values in strings and messages", () => {
    const { logger, lines } = capture();
    logger.info(
      { url: "postgres://parley:pw123@localhost:5433/parley" },
      "key sk-ant-abcdefghijklmnop",
    );
    const out = lines.join("");
    expect(out).not.toContain("pw123");
    expect(out).not.toContain("sk-ant-abcdefghijklmnop");
    expect(out).toContain("localhost:5433");
  });

  it("masks bearer tokens", () => {
    expect(redactString("Authorization: Bearer abc.def.ghi")).toBe(
      "Authorization: Bearer [REDACTED]",
    );
  });

  it("masks PII in log values and messages, keeping a phone's last 4 digits", () => {
    const { logger, lines } = capture();
    logger.info(
      { transcript: "I'm Sam, 317-555-0100, sam@example.com, card 4111 1111 1111 1111" },
      "caller said ssn 123-45-6789 at 10:30",
    );
    const out = lines.join("");
    for (const pii of ["555-0100", "sam@example.com", "4111 1111", "123-45-6789"]) {
      expect(out).not.toContain(pii);
    }
    expect(out).toContain("[phone ending 0100]");
    expect(out).toContain("[email]");
    expect(out).toContain("[card]");
    expect(out).toContain("[ssn]");
    expect(out).toContain("at 10:30");
  });
});

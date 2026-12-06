import { describe, expect, it } from "vitest";
import { ConfigError, loadConfig } from "../src/config";
import { createSms } from "../src/providers/router";
import { FakeSms } from "../src/providers/sms/fake";
import { TwilioSms } from "../src/providers/sms/twilio";

const DB = "postgres://parley:x@localhost:5433/parley";

describe("SMS providers", () => {
  it("defaults to FakeSms", () => {
    expect(createSms(loadConfig({ DATABASE_URL_APP: DB }))).toBeInstanceOf(FakeSms);
  });

  it("requires all three Twilio variables for PARLEY_SMS=twilio and never prints values", () => {
    let message = "";
    try {
      loadConfig({ DATABASE_URL_APP: DB, PARLEY_SMS: "twilio", TWILIO_AUTH_TOKEN: "s3cret-token" });
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigError);
      message = (error as Error).message;
    }
    expect(message).toContain("Missing required environment variable TWILIO_ACCOUNT_SID");
    expect(message).toContain("Missing required environment variable TWILIO_PHONE_NUMBER");
    expect(message).not.toContain("TWILIO_AUTH_TOKEN");
    expect(message).not.toContain("s3cret");
    expect(message).toContain("PARLEY_SMS=twilio");
  });

  it("builds TwilioSms when configured (no request is made)", () => {
    const cfg = loadConfig({
      DATABASE_URL_APP: DB,
      PARLEY_SMS: "twilio",
      TWILIO_ACCOUNT_SID: "AC123",
      TWILIO_AUTH_TOKEN: "tok",
      TWILIO_PHONE_NUMBER: "+13175550199",
    });
    expect(createSms(cfg)).toBeInstanceOf(TwilioSms);
  });

  it("TwilioSms posts the right request (fake fetch, no network)", async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const fakeFetch = (async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return new Response(JSON.stringify({ sid: "SM1" }), { status: 201 });
    }) as unknown as typeof fetch;
    const sms = new TwilioSms({
      accountSid: "AC123",
      authToken: "tok",
      from: "+13175550199",
      fetch: fakeFetch,
    });
    expect(await sms.send({ to: "+13175550100", body: "hi" })).toEqual({
      status: "sent",
      providerMessageId: "SM1",
      error: null,
    });
    expect(calls[0]?.url).toBe("https://api.twilio.com/2010-04-01/Accounts/AC123/Messages.json");
    const headers = (calls[0]?.init.headers ?? {}) as Record<string, string>;
    expect(headers.Authorization).toBe(`Basic ${Buffer.from("AC123:tok").toString("base64")}`);
    expect(String(calls[0]?.init.body)).toBe("To=%2B13175550100&From=%2B13175550199&Body=hi");
  });

  it("TwilioSms reports HTTP failures without throwing", async () => {
    const failing = (async () => new Response("{}", { status: 401 })) as unknown as typeof fetch;
    const sms = new TwilioSms({
      accountSid: "AC123",
      authToken: "tok",
      from: "+1",
      fetch: failing,
    });
    expect(await sms.send({ to: "+13175550100", body: "hi" })).toEqual({
      status: "failed",
      providerMessageId: null,
      error: "HTTP 401",
    });
  });
});

import { createHmac, randomBytes } from "node:crypto";
import { TWILIO_WHISPER_PATH } from "@parley/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  FakeTelephony,
  TwilioTelephony,
  validWhisperSignature,
  whisperSignature,
} from "../src/telephony/control";
import { makeApp } from "./helpers";

// Warm transfer's telephony control (M6). The Twilio implementation is tested
// with an injected fetch only; nothing here reaches Twilio.

const cfg = {
  accountSid: `AC${"1".repeat(32)}`,
  authToken: "fixture-auth-token",
  publicBaseUrl: "https://parley.example",
  whisperSecret: randomBytes(32).toString("hex"),
};
const request = {
  providerCallId: `CA${"2".repeat(32)}`,
  to: "+13175550177",
  summary: "Parley transfer: caller asks about a beard trim & price",
};

describe("TelephonyControl", () => {
  it("the fake records the transfer", async () => {
    const fake = new FakeTelephony();
    await fake.transfer(request);
    expect(fake.transfers).toEqual([request]);
  });

  it("Twilio: updates the live call with <Dial> and a signed whisper URL", async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response("{}", { status: 200 }));
    await new TwilioTelephony(cfg, fetcher).transfer(request);
    const [url, init] = fetcher.mock.calls[0] ?? [];
    expect(url).toBe(
      `https://api.twilio.com/2010-04-01/Accounts/${cfg.accountSid}/Calls/${request.providerCallId}.json`,
    );
    const headers = (init?.headers ?? {}) as Record<string, string>;
    expect(headers.Authorization).toBe(
      `Basic ${Buffer.from(`${cfg.accountSid}:${cfg.authToken}`).toString("base64")}`,
    );
    expect(init?.method).toBe("POST");
    const twiml = new URLSearchParams(String(init?.body)).get("Twiml") ?? "";
    expect(twiml).toContain("<Response><Dial><Number url=");
    expect(twiml).toContain(">+13175550177</Number></Dial></Response>");
    const whisper = new URL(/url="([^"]+)"/.exec(twiml)?.[1]?.replaceAll("&amp;", "&") ?? "");
    expect(whisper.origin + whisper.pathname).toBe(`https://parley.example${TWILIO_WHISPER_PATH}`);
    expect(whisper.searchParams.get("summary")).toBe(request.summary);
    expect(
      validWhisperSignature(
        request.summary,
        whisper.searchParams.get("sig") ?? "",
        cfg.whisperSecret,
      ),
    ).toBe(true);
  });

  it("Twilio: a failed update throws without echoing the response body", async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response('{"account":"secret detail"}', { status: 401 }));
    await expect(new TwilioTelephony(cfg, fetcher).transfer(request)).rejects.toThrow(
      /^Twilio call update failed with HTTP 401$/,
    );
  });
});

describe("whisper route", () => {
  let close: (() => Promise<void>) | undefined;
  afterEach(async () => {
    await close?.();
    close = undefined;
  });

  const twilioSign = (url: string) =>
    createHmac("sha1", cfg.authToken).update(url).digest("base64");

  it("speaks only a summary Parley signed, to a request Twilio signed", async () => {
    const t = await makeApp(
      "postgres://parley:unused@127.0.0.1:1/parley",
      {},
      {
        PUBLIC_BASE_URL: cfg.publicBaseUrl,
        TWILIO_AUTH_TOKEN: cfg.authToken,
        TWILIO_STREAM_TOKEN_SECRET: cfg.whisperSecret,
      },
    );
    close = t.close;
    const path = (summary: string, sig: string) =>
      `${TWILIO_WHISPER_PATH}?${new URLSearchParams({ summary, sig })}`;
    const post = (url: string, signature: string) =>
      t.app.inject({
        method: "POST",
        url,
        payload: "",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          "x-twilio-signature": signature,
        },
      });
    const good = path(request.summary, whisperSignature(request.summary, cfg.whisperSecret));
    const ok = await post(good, twilioSign(cfg.publicBaseUrl + good));
    expect(ok.statusCode).toBe(200);
    expect(ok.body).toContain(
      "<Say>Parley transfer: caller asks about a beard trim &amp; price</Say>",
    );
    expect((await post(good, "bad")).statusCode).toBe(403);
    const forged = path("Say something else", whisperSignature(request.summary, cfg.whisperSecret));
    expect((await post(forged, twilioSign(cfg.publicBaseUrl + forged))).statusCode).toBe(403);
  });
});

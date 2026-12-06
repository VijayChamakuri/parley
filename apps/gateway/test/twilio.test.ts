import { createHmac, randomBytes } from "node:crypto";
import { createSql, DEMO_TENANT_ID, requireDatabaseUrl } from "@parley/db";
import { createAppTestDatabase } from "@parley/db/testing";
import { TWILIO_MEDIA_PATH, TWILIO_VOICE_PATH, UNKNOWN_NUMBER_LINE } from "@parley/shared";
import { afterEach, expect, it, vi } from "vitest";
import { buildApp } from "../src/app";
import { linkPhoneNumber } from "../src/cli/phone-link";
import { loadConfig, parseLinkConfig } from "../src/config";
import { createLogger } from "../src/logger";
import { validTwilioSignature } from "../src/telephony/signature";
import { createStreamToken, verifyStreamToken } from "../src/telephony/stream-token";

const PUBLIC_BASE_URL = "https://parley.example";
const callSid = `CA${"1".repeat(32)}`;
const accountSid = `AC${"2".repeat(32)}`;
const from = "+13175550100";
const auth = randomBytes(16).toString("hex");
const secret = randomBytes(32).toString("hex");
const sql = createSql(requireDatabaseUrl());
let app: Awaited<ReturnType<typeof buildApp>> | undefined;
afterEach(async () => {
  await app?.close();
  app = undefined;
});

async function setup(enabled: boolean, extra: Record<string, string> = {}) {
  const env = enabled
    ? { PUBLIC_BASE_URL, TWILIO_AUTH_TOKEN: auth, TWILIO_STREAM_TOKEN_SECRET: secret, ...extra }
    : {};
  app = await buildApp({
    config: loadConfig({ DATABASE_URL_APP: requireDatabaseUrl(), ...env }),
    sql,
    logger: createLogger("silent"),
  });
  return app;
}

const form = new URLSearchParams({
  From: from,
  CallSid: callSid,
  AccountSid: accountSid,
}).toString();
const signature = createHmac("sha1", auth)
  .update(
    `${PUBLIC_BASE_URL}${TWILIO_VOICE_PATH}AccountSid${accountSid}CallSid${callSid}From${from}`,
  )
  .digest("base64");

it("checks all Twilio form fields in canonical order and rejects a bad or missing signature", () => {
  const url = PUBLIC_BASE_URL + TWILIO_VOICE_PATH;
  const fields = new Map(new URLSearchParams(form));
  expect(validTwilioSignature(url, fields, signature, auth)).toBe(true);
  expect(validTwilioSignature(url, fields, "wrong", auth)).toBe(false);
  expect(validTwilioSignature(url, fields, undefined, auth)).toBe(false);
  fields.set("UnmodeledField", "changed");
  expect(validTwilioSignature(url, fields, signature, auth)).toBe(false);
});

it("issues a 60-second token bound to the call SID and caller number", () => {
  const token = createStreamToken(callSid, from, secret, 100);
  expect(verifyStreamToken(token, callSid, from, secret, 60_099)).toBe(true);
  expect(verifyStreamToken(token, callSid, from, secret, 60_100)).toBe(false);
  expect(verifyStreamToken(token, `CA${"0".repeat(32)}`, from, secret, 100)).toBe(false);
  expect(verifyStreamToken(token, callSid, null, secret, 100)).toBe(false);
  expect(verifyStreamToken(token.slice(0, -1), callSid, from, secret, 100)).toBe(false);
  // A token bound to a tenant does not verify for another tenant, or for none.
  const tenantA = "00000000-0000-4000-8000-00000000000a";
  const bound = createStreamToken(callSid, from, secret, 100, tenantA);
  expect(verifyStreamToken(bound, callSid, from, secret, 100, tenantA)).toBe(true);
  expect(verifyStreamToken(bound, callSid, from, secret, 100, DEMO_TENANT_ID)).toBe(false);
  expect(verifyStreamToken(bound, callSid, from, secret, 100)).toBe(false);
});

it("returns signed TwiML and rejects spoofed requests without creating a call", async () => {
  // A bench gateway keeps the demo fallback for a number no tenant owns (M6).
  const app = await setup(true, { PARLEY_BENCH: "true" });
  const req = {
    method: "POST" as const,
    url: TWILIO_VOICE_PATH,
    payload: form,
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      host: "parley.example",
      "cf-connecting-ip": "192.0.2.1",
    },
  };
  const res = await app.inject({
    ...req,
    headers: { ...req.headers, "x-twilio-signature": signature },
  });
  expect(res.statusCode).toBe(200);
  expect(res.headers["content-type"]).toContain("text/xml");
  expect(res.body).toContain('<Response><Connect><Stream url="wss://parley.example/twilio/media">');
  expect(res.body).toContain(`<Parameter name="callSid" value="${callSid}"/>`);
  expect(res.body).toContain(`<Parameter name="callerPhone" value="${from}"/>`);
  const token = /name="token" value="([^"]+)"/.exec(res.body)?.[1] ?? "";
  // No dialled number in the form, on a bench gateway: the demo tenant, signed into the token.
  expect(res.body).toContain(`<Parameter name="tenantId" value="${DEMO_TENANT_ID}"/>`);
  expect(verifyStreamToken(token, callSid, from, secret, Date.now(), DEMO_TENANT_ID)).toBe(true);
  expect(verifyStreamToken(token, callSid, from, secret)).toBe(false);
  expect((await app.inject(req)).statusCode).toBe(403);
  expect(
    (await app.inject({ ...req, headers: { ...req.headers, "x-twilio-signature": "bad" } }))
      .statusCode,
  ).toBe(403);
});

it("routes a call to the tenant that owns the dialled number, as the app role", async () => {
  const db = await createAppTestDatabase();
  try {
    const [shop] = await db.owner<{ id: string }[]>`
      insert into tenants (name, phone_number) values ('Corner Shop', '+13175550199') returning id`;
    app = await buildApp({
      config: loadConfig({
        DATABASE_URL_APP: db.appUrl,
        PUBLIC_BASE_URL,
        TWILIO_AUTH_TOKEN: auth,
        TWILIO_STREAM_TOKEN_SECRET: secret,
      }),
      sql: db.app,
      logger: createLogger("silent"),
    });
    const call = async (to: string) => {
      const params = { AccountSid: accountSid, CallSid: callSid, From: from, To: to };
      const canonical = Object.keys(params)
        .sort()
        .map((k) => k + params[k as keyof typeof params])
        .join("");
      const res = await app?.inject({
        method: "POST",
        url: TWILIO_VOICE_PATH,
        payload: new URLSearchParams(params).toString(),
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          host: "parley.example",
          "x-twilio-signature": createHmac("sha1", auth)
            .update(PUBLIC_BASE_URL + TWILIO_VOICE_PATH + canonical)
            .digest("base64"),
        },
      });
      expect(res?.statusCode).toBe(200);
      const body = res?.body ?? "";
      const tenant = /name="tenantId" value="([^"]+)"/.exec(body)?.[1];
      if (tenant === undefined) return { tenant, body };
      const token = /name="token" value="([^"]+)"/.exec(body)?.[1] ?? "";
      expect(verifyStreamToken(token, callSid, from, secret, Date.now(), tenant)).toBe(true);
      return { tenant, body };
    };
    expect((await call("(317) 555-0199")).tenant).toBe(shop?.id);
    // M6: a number no tenant owns is rejected with a spoken line and a hang-up.
    const unknown = await call("+13175550142");
    expect(unknown.tenant).toBeUndefined();
    expect(unknown.body).toContain(`<Say>${UNKNOWN_NUMBER_LINE}</Say><Hangup/>`);
    expect(unknown.body).not.toContain("<Stream");
    const calls = await db.owner`select 1 from calls`;
    expect(calls).toHaveLength(0);
  } finally {
    await app?.close();
    app = undefined;
    await db.drop();
  }
});

it("treats absent phone config as unavailable and restricts tunneled routes", async () => {
  const app = await setup(false);
  const tunnel = { host: "parley.example", "cf-connecting-ip": "192.0.2.1" };
  for (const url of ["/healthz", "/readyz?test=1", "/v1/session"]) {
    expect((await app.inject({ url, headers: tunnel })).statusCode).toBe(404);
  }
  await expect(app.injectWS("/v1/session", { headers: tunnel })).rejects.toThrow(/404/);
  expect(
    (await app.inject({ url: "/healthz", headers: { ...tunnel, host: "127.0.0.1:8788" } }))
      .statusCode,
  ).toBe(404);
  expect(
    (await app.inject({ url: "/healthz", headers: { ...tunnel, host: "localhost:8788" } }))
      .statusCode,
  ).toBe(404);
  expect(
    (await app.inject({ url: "/healthz", headers: { host: "parley.example" } })).statusCode,
  ).toBe(200);
  expect(
    (await app.inject({ method: "POST", url: TWILIO_VOICE_PATH, headers: tunnel })).statusCode,
  ).toBe(503);
  expect((await app.inject({ url: TWILIO_MEDIA_PATH, headers: tunnel })).statusCode).toBe(503);
});

it("lists only the selected owned number then updates only its Voice webhook", async () => {
  const sid = `PN${"3".repeat(32)}`;
  const fetcher = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ incoming_phone_numbers: [{ sid, phone_number: from }] }))
    .mockResolvedValueOnce(Response.json({ sid }));
  const cfg = parseLinkConfig({
    PUBLIC_BASE_URL,
    TWILIO_ACCOUNT_SID: accountSid,
    TWILIO_AUTH_TOKEN: auth,
    TWILIO_PHONE_NUMBER: from,
  });
  expect(cfg.success).toBe(true);
  if (!cfg.success) throw new Error("test configuration failed");
  expect(await linkPhoneNumber(cfg.data, fetcher)).toBe(PUBLIC_BASE_URL + TWILIO_VOICE_PATH);
  const list = new URL(String(fetcher.mock.calls[0]?.[0]));
  const base = `/2010-04-01/Accounts/${accountSid}/IncomingPhoneNumbers`;
  expect(list.origin).toBe("https://api.twilio.com");
  expect(list.pathname).toBe(`${base}.json`);
  expect(list.searchParams.get("PhoneNumber")).toBe(from);
  expect(fetcher.mock.calls[0]?.[1]?.method).toBeUndefined();
  expect(fetcher.mock.calls[1]?.[0]).toBe(`https://api.twilio.com${base}/${sid}.json`);
  expect(fetcher.mock.calls[1]?.[1]?.method).toBe("POST");
  expect(Object.fromEntries(fetcher.mock.calls[1]?.[1]?.body as URLSearchParams)).toEqual({
    VoiceUrl: PUBLIC_BASE_URL + TWILIO_VOICE_PATH,
    VoiceMethod: "POST",
  });
  expect(fetcher).toHaveBeenCalledTimes(2);
});

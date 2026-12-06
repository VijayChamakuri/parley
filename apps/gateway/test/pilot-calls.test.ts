import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEMO_TENANT_ID } from "@parley/db";
import { createAppTestDatabase } from "@parley/db/testing";
import { LocalRecordingStore } from "@parley/recordings";
import {
  FAILURE_VOICEMAIL_LINE,
  MULAW_FRAME_BYTES,
  NO_TRANSFER_LINE,
  TRANSFER_LINE,
  TWILIO_MEDIA_PATH,
  type TwilioOutgoing,
  twilioOutgoingSchema,
  VOICEMAIL_PROMPT,
  VOICEMAIL_UNAVAILABLE_PROMPT,
} from "@parley/shared";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type WebSocket from "ws";
import { buildApp } from "../src/app";
import { encodeMulaw } from "../src/audio/mulaw";
import { loadConfig } from "../src/config";
import { createLogger } from "../src/logger";
import { bookingDemoScript, FakeAsr, FakeLlm, FakeTts } from "../src/providers/fake";
import type { AsrProvider, LlmProvider } from "../src/providers/types";
import { FakeTelephony } from "../src/telephony/control";
import { createStreamToken } from "../src/telephony/stream-token";
import { FlakyAsr, HangingLlm } from "./flaky-providers";
import { pause, waitFor } from "./voice-helpers";

// M6 phone-path behaviour against real Postgres as the app role: voicemail,
// warm transfer, capacity and drain voicemails, and the failure fallback.

const sid = (prefix: string) => prefix + randomBytes(16).toString("hex");
const accountSid = sid("AC");
const secret = randomBytes(32).toString("hex");
const callerPhone = "+13175550100";

let db: Awaited<ReturnType<typeof createAppTestDatabase>>;
let dir: string;
let local: LocalRecordingStore;
let app: Awaited<ReturnType<typeof buildApp>> | undefined;
let sockets: WebSocket[] = [];

beforeAll(async () => {
  db = await createAppTestDatabase();
  dir = await mkdtemp(join(tmpdir(), "parley-pilot-"));
  local = new LocalRecordingStore(dir);
});
afterEach(async () => {
  for (const socket of sockets) socket.terminate();
  sockets = [];
  await app?.close();
  app = undefined;
  await db.owner`update tenants set transfer_phone = null where id = ${DEMO_TENANT_ID}`;
});
afterAll(async () => {
  await db?.drop();
  if (dir) await rm(dir, { recursive: true, force: true });
});

async function startApp(
  opts: {
    env?: Record<string, string>;
    llm?: () => LlmProvider;
    telephony?: FakeTelephony;
    asr?: () => AsrProvider;
  } = {},
) {
  app = await buildApp({
    sql: db.app,
    config: loadConfig({
      DATABASE_URL_APP: db.appUrl,
      TWILIO_STREAM_TOKEN_SECRET: secret,
      MAX_CALL_SECONDS: "30",
      ...opts.env,
    }),
    logger: createLogger("silent"),
    sessions: {
      providers: () => ({
        mode: "fake",
        asr:
          opts.asr?.() ??
          new FakeAsr({
            partialEveryMs: 20,
            endpointingMs: 40,
            transcripts: [
              "Can I talk to a person?",
              "My card is 4111 1111 1111 1111, please call me back at 317-555-0100.",
            ],
          }),
        llm: opts.llm?.() ?? new FakeLlm({ script: bookingDemoScript }),
        tts: new FakeTts({ firstChunkDelayMs: 5, msPerChar: 2, chunkMs: 31 }),
      }),
      options: { llmTimeoutMs: 300 },
    },
    recordingStore: local,
    telephony: opts.telephony ?? new FakeTelephony(),
  });
  await app.ready();
  return app;
}

/** A Twilio media stream that acknowledges every playback mark, like Twilio does. */
async function connect(server: NonNullable<typeof app>) {
  const callSid = sid("CA");
  const streamSid = sid("MZ");
  const ws = await server.injectWS(TWILIO_MEDIA_PATH, {
    headers: { host: "parley.example", "cf-connecting-ip": "192.0.2.1" },
  });
  sockets.push(ws);
  const closed = once(ws, "close");
  const events: TwilioOutgoing[] = [];
  let sequence = 0;
  let chunk = 0;
  const send = (event: string, body: object) =>
    ws.send(JSON.stringify({ event, streamSid, sequenceNumber: String(++sequence), ...body }));
  ws.on("message", (raw) => {
    const event = twilioOutgoingSchema.parse(JSON.parse(raw.toString()));
    events.push(event);
    if (event.event === "mark") send("mark", { mark: { name: event.mark.name } });
  });
  send("connected", { protocol: "Call", version: "1.0.0" });
  send("start", {
    start: {
      streamSid,
      accountSid,
      callSid,
      tracks: ["inbound"],
      mediaFormat: { encoding: "audio/x-mulaw", sampleRate: 8000, channels: 1 },
      customParameters: {
        callSid,
        callerPhone,
        tenantId: DEMO_TENANT_ID,
        token: createStreamToken(callSid, callerPhone, secret, Date.now(), DEMO_TENANT_ID),
      },
    },
  });
  const frame = (samples: Uint8Array) =>
    send("media", {
      media: {
        track: "inbound",
        chunk: String(++chunk),
        timestamp: String((chunk - 1) * 20),
        payload: Buffer.from(samples).toString("base64"),
      },
    });
  return {
    callSid,
    closed,
    events,
    marks: () => events.flatMap((e) => (e.event === "mark" ? [e.mark.name] : [])),
    speak: () => {
      const loud = encodeMulaw(new Int16Array(MULAW_FRAME_BYTES).fill(4000));
      const quiet = new Uint8Array(MULAW_FRAME_BYTES).fill(0xff);
      for (let n = 0; n < 6; n++) frame(loud);
      for (let n = 0; n < 6; n++) frame(quiet);
    },
    stop: () => send("stop", { stop: { accountSid, callSid } }),
  };
}

const callRow = async (callSid: string) =>
  (
    await db.owner<
      {
        id: string;
        status: string;
        outcome: string | null;
        voicemail_reason: string | null;
        transfer_to_last4: string | null;
        failure_stage: string | null;
        failure_count: number;
      }[]
    >`select id, status, outcome, voicemail_reason, transfer_to_last4, failure_stage, failure_count
      from calls where provider_call_id = ${callSid}`
  )[0];

const turnTexts = async (callId: string) =>
  (
    await db.owner<{ role: string; text: string }[]>`
      select role, coalesce(text, '') as text from turns where call_id = ${callId} order by idx`
  ).map((t) => `${t.role}: ${t.text}`);

/** Speak once after the greeting, wait for the agent's reply mark, then speak a message. */
async function leaveMessageAfterReply(client: Awaited<ReturnType<typeof connect>>) {
  await waitFor(() => client.marks().includes("turn-0-greeting"), { label: "greeting" });
  client.speak();
  await waitFor(() => client.marks().includes("turn-2-reply"), { label: "reply played" });
  await pause(50);
  client.speak();
  await pause(300);
  client.stop();
  await client.closed;
}

describe("warm transfer", () => {
  it("says one line, hands the call to the tenant's number, records it and audits it", async () => {
    await db.owner`update tenants set transfer_phone = '+13175550177' where id = ${DEMO_TENANT_ID}`;
    const telephony = new FakeTelephony();
    const server = await startApp({ telephony });
    const client = await connect(server);
    await waitFor(() => client.marks().includes("turn-0-greeting"), { label: "greeting" });
    client.speak(); // "Can I talk to a person?"
    await client.closed; // the gateway ends its side after the hand-off
    await vi.waitFor(async () => expect((await callRow(client.callSid))?.status).toBe("completed"));

    expect(telephony.transfers).toHaveLength(1);
    expect(telephony.transfers[0]).toMatchObject({
      providerCallId: client.callSid,
      to: "+13175550177",
    });
    expect(telephony.transfers[0]?.summary).toMatch(/^Parley transfer: /);
    const call = await callRow(client.callSid);
    expect(call).toMatchObject({ outcome: "transferred", transfer_to_last4: "0177" });
    expect((await turnTexts(call?.id ?? "")).at(-1)).toBe(`agent: ${TRANSFER_LINE}`);
    const audit = await db.owner<{ action: string; meta: Record<string, unknown> }[]>`
      select action, meta from audit_log where target_id = ${call?.id ?? ""}`;
    expect(audit).toEqual([{ action: "call_transfer", meta: { reason: "caller_request" } }]);
  });

  it("with no transfer number, says nobody is available and takes a voicemail", async () => {
    const telephony = new FakeTelephony();
    const server = await startApp({ telephony });
    const client = await connect(server);
    await leaveMessageAfterReply(client);
    await vi.waitFor(async () => expect((await callRow(client.callSid))?.status).toBe("completed"));
    expect(telephony.transfers).toHaveLength(0);
    const call = await callRow(client.callSid);
    expect(call).toMatchObject({ outcome: "voicemail", voicemail_reason: "no_transfer_number" });
    const texts = await turnTexts(call?.id ?? "");
    expect(texts).toContain(`agent: ${NO_TRANSFER_LINE}`);
    // The voicemail: one caller turn, card masked as in M5, phone kept.
    expect(texts.at(-1)).toBe("caller: My card is [card], please call me back at 317-555-0100.");
    const [rec] =
      await db.owner`select storage_key from recordings where call_id = ${call?.id ?? ""}`;
    expect(rec).toBeDefined();
  });
});

describe("voicemail", () => {
  it("a caller who asks to leave a message hears the prompt and leaves one", async () => {
    const server = await startApp({
      llm: () =>
        new FakeLlm({
          script: (request, i) =>
            i === 0
              ? { toolCalls: [{ name: "leave_voicemail", input: {} }] }
              : bookingDemoScript(request),
        }),
    });
    const client = await connect(server);
    await leaveMessageAfterReply(client);
    await vi.waitFor(async () => expect((await callRow(client.callSid))?.status).toBe("completed"));
    const call = await callRow(client.callSid);
    expect(call).toMatchObject({ outcome: "voicemail", voicemail_reason: "requested" });
    const texts = await turnTexts(call?.id ?? "");
    expect(texts[0]?.startsWith("agent: Hi, thanks for calling. This call may be recorded.")).toBe(
      true,
    );
    expect(texts).toContain(`agent: ${VOICEMAIL_PROMPT}`);
    expect(texts.at(-1)).toContain("[card]");
  });

  it("over capacity: the disclosure, then straight to voicemail, counted", async () => {
    const server = await startApp({ env: { MAX_CONCURRENT_CALLS: "1" } });
    const first = await connect(server);
    await waitFor(() => first.marks().includes("turn-0-greeting"), { label: "first call up" });
    const second = await connect(server);
    await waitFor(() => second.marks().includes("turn-0-line"), { label: "voicemail prompt" });
    await pause(50);
    second.speak();
    await pause(300);
    second.stop();
    await second.closed;
    await vi.waitFor(async () => expect((await callRow(second.callSid))?.status).toBe("completed"));
    const call = await callRow(second.callSid);
    expect(call).toMatchObject({ outcome: "voicemail", voicemail_reason: "over_capacity" });
    const [notice] = await turnTexts(call?.id ?? "");
    expect(notice).toBe(
      `agent: Hi, thanks for calling. This call may be recorded. ${VOICEMAIL_UNAVAILABLE_PROMPT}`,
    );
    expect(server.lifecycle.counts.overCapacity).toBe(1);
    first.stop();
    await first.closed;
  });

  it("while draining: new phone calls go to voicemail", async () => {
    const server = await startApp();
    server.lifecycle.draining = true;
    const client = await connect(server);
    await waitFor(() => client.marks().includes("turn-0-line"), { label: "voicemail prompt" });
    client.stop();
    await client.closed;
    await vi.waitFor(async () => expect((await callRow(client.callSid))?.status).toBe("completed"));
    expect(await callRow(client.callSid)).toMatchObject({
      outcome: "voicemail",
      voicemail_reason: "draining",
    });
    expect(server.lifecycle.counts.drainVoicemails).toBe(1);
  });

  it("ends a voicemail at VOICEMAIL_MAX_SECONDS", async () => {
    const server = await startApp({ env: { VOICEMAIL_MAX_SECONDS: "5" } });
    server.lifecycle.draining = true;
    const client = await connect(server);
    await waitFor(() => client.marks().includes("turn-0-line"), { label: "voicemail prompt" });
    const started = Date.now();
    await client.closed; // the gateway hangs up; the caller never does
    const took = Date.now() - started;
    expect(took).toBeGreaterThanOrEqual(4500);
    expect(took).toBeLessThan(8000);
  }, 15_000);
});

describe("failure fallback on a phone call", () => {
  it("an LLM timeout gets the fallback line, then voicemail, and the call row records it", async () => {
    const server = await startApp({ llm: () => new HangingLlm() });
    const client = await connect(server);
    await waitFor(() => client.marks().includes("turn-0-greeting"), { label: "greeting" });
    client.speak();
    await waitFor(() => client.marks().includes("turn-3-line"), {
      timeoutMs: 4000,
      label: "fallback line",
    });
    await pause(50);
    client.speak();
    await pause(300);
    client.stop();
    await client.closed;
    await vi.waitFor(async () => expect((await callRow(client.callSid))?.status).toBe("completed"));
    const call = await callRow(client.callSid);
    expect(call).toMatchObject({
      outcome: "voicemail",
      voicemail_reason: "failure",
      failure_stage: "llm",
      failure_count: 1,
    });
    expect(await turnTexts(call?.id ?? "")).toContain(`agent: ${FAILURE_VOICEMAIL_LINE}`);
  });

  it("an ASR reconnect that cannot even start gets the fallback line, then voicemail", async () => {
    let asr: FlakyAsr | undefined;
    const server = await startApp({
      asr: () => {
        asr = new FlakyAsr({ partialEveryMs: 20, endpointingMs: 40, transcripts: ["Hello?"] });
        return asr;
      },
    });
    const client = await connect(server);
    await waitFor(() => client.marks().includes("turn-0-greeting"), { label: "greeting" });
    if (!asr) throw new Error("no asr");
    asr.throwNextStarts = 1;
    asr.drop();
    await waitFor(() => client.marks().some((m) => m.endsWith("-line")), {
      timeoutMs: 4000,
      label: "fallback line",
    });
    await pause(50);
    client.stop();
    await client.closed;
    await vi.waitFor(async () => expect((await callRow(client.callSid))?.status).toBe("completed"));
    const call = await callRow(client.callSid);
    expect(call).toMatchObject({
      outcome: "voicemail",
      voicemail_reason: "failure",
      failure_stage: "asr",
    });
    expect(await turnTexts(call?.id ?? "")).toContain(`agent: ${FAILURE_VOICEMAIL_LINE}`);
  });
});

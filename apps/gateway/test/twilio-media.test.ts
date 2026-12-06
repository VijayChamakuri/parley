import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDb, createSql, DEMO_TENANT_ID, runMigrations, type Sql, seed } from "@parley/db";
import { getRecording, listCalls } from "@parley/db/dashboard";
import { createTempDatabase } from "@parley/db/testing";
import { LocalRecordingStore } from "@parley/recordings";
import {
  MULAW_FRAME_BYTES,
  PHONE_DISCLOSURE,
  PHONE_TIMEOUT_GOODBYE,
  TWILIO_MEDIA_PATH,
  type TwilioOutgoing,
  twilioOutgoingSchema,
} from "@parley/shared";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import type WebSocket from "ws";
import { buildApp } from "../src/app";
import { encodeMulaw } from "../src/audio/mulaw";
import { loadConfig } from "../src/config";
import { createLogger } from "../src/logger";
import { collectM1Results, resultsFileName } from "../src/measure/m1";
import { FakeAsr, FakeLlm, FakeTts } from "../src/providers/fake";
import type { AsrProvider, Providers } from "../src/providers/types";
import { createStreamToken } from "../src/telephony/stream-token";
import { waitFor } from "./voice-helpers";

const sid = (prefix: string) => prefix + randomBytes(16).toString("hex");
const accountSid = sid("AC");
const secret = randomBytes(32).toString("hex");
const callerPhone = "+13175550100";
let sql: Sql;
let appSql: Sql;
let databaseUrl: string;
let drop: () => Promise<void>;
let directory: string;
let local: LocalRecordingStore;
let app: Awaited<ReturnType<typeof buildApp>> | undefined;
let sockets: WebSocket[] = [];

beforeAll(async () => {
  ({ sql: appSql, url: databaseUrl, drop } = await createTempDatabase());
  await runMigrations(appSql);
  await seed(createDb(appSql));
  sql = createSql(databaseUrl);
  directory = await mkdtemp(join(tmpdir(), "parley-media-"));
  local = new LocalRecordingStore(directory);
});
afterEach(async () => {
  for (const socket of sockets) socket.terminate();
  sockets = [];
  await app?.close();
  app = undefined;
});
afterAll(async () => {
  await sql?.end();
  await drop?.();
  if (directory) await rm(directory, { recursive: true, force: true });
});

async function startApp(maxSeconds = "10", failWrite = false, providers?: () => Providers) {
  app = await buildApp({
    sql: appSql,
    config: loadConfig({
      DATABASE_URL_APP: databaseUrl,
      TWILIO_STREAM_TOKEN_SECRET: secret,
      MAX_CALL_SECONDS: maxSeconds,
    }),
    logger: createLogger("silent"),
    sessions: {
      providers:
        providers ??
        (() => ({
          mode: "fake",
          asr: new FakeAsr({ partialEveryMs: 20, endpointingMs: 40 }),
          llm: new FakeLlm(),
          tts: new FakeTts({ firstChunkDelayMs: 5, msPerChar: 3, chunkMs: 31 }),
        })),
    },
    recordingStore: failWrite
      ? {
          storage: "local",
          write: async () => {
            throw new Error("fixture failure");
          },
          read: async () => null,
          delete: async () => {},
        }
      : local,
  });
  await app.ready();
  return app;
}

async function connect(
  server: Awaited<ReturnType<typeof startApp>>,
  callSid = sid("CA"),
  autoMark = false,
  badToken = false,
  extraParams: Record<string, string> = {},
) {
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
  const mark = (name: string) => send("mark", { mark: { name } });
  const start = () =>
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
          // As from Twilio: the voice webhook resolved the tenant and signed it (M5, M6).
          tenantId: DEMO_TENANT_ID,
          token: badToken
            ? "invalid"
            : createStreamToken(callSid, callerPhone, secret, Date.now(), DEMO_TENANT_ID),
          ...extraParams,
        },
      },
    });
  ws.on("message", (raw) => {
    const event = twilioOutgoingSchema.parse(JSON.parse(raw.toString()));
    events.push(event);
    if (autoMark && event.event === "mark") mark(event.mark.name);
  });
  send("connected", { protocol: "Call", version: "1.0.0" });
  start();
  const frame = (samples: Uint8Array) =>
    send("media", {
      media: {
        track: "inbound",
        chunk: String(++chunk),
        timestamp: String((chunk - 1) * 20),
        payload: Buffer.from(samples).toString("base64"),
      },
    });
  const speak = () => {
    const loud = encodeMulaw(new Int16Array(MULAW_FRAME_BYTES).fill(4000));
    const silent = new Uint8Array(MULAW_FRAME_BYTES).fill(0xff);
    for (let n = 0; n < 6; n++) frame(loud);
    for (let n = 0; n < 4; n++) frame(silent);
  };
  return {
    closed,
    callSid,
    streamSid,
    start,
    events,
    mark,
    speak,
    stop: () => send("stop", { stop: { accountSid, callSid } }),
    hasMark: (name: string) => events.some((e) => e.event === "mark" && e.mark.name === name),
  };
}

it("protects the disclosure, sends 20 ms frames, clears a barged-in reply and saves one phone recording", async () => {
  const server = await startApp();
  const client = await connect(server);
  await waitFor(() => client.hasMark("turn-0-notice"));
  client.start(); // Twilio retry on the same stream.
  client.speak();
  await vi.waitFor(async () => {
    const [caller] = await sql`select t.idx from turns t join calls c on c.id = t.call_id
      where c.provider_call_id = ${client.callSid} and t.role = 'caller'`;
    expect(caller).toBeDefined();
  });
  expect(client.events.some((evt) => evt.event === "clear")).toBe(false);
  expect(client.hasMark("turn-0-greeting")).toBe(false);
  client.mark("turn-0-notice");
  await waitFor(() => client.hasMark("turn-0-greeting"));
  client.mark("turn-0-greeting");
  await waitFor(() => client.hasMark("turn-2-reply"));

  const duplicate = await connect(server, client.callSid);
  expect(await duplicate.closed).toEqual([1000, expect.anything()]);
  expect(duplicate.events).toHaveLength(0);
  client.speak(); // The prior reply is still speaking until its mark is echoed.
  await waitFor(() => client.events.some((evt) => evt.event === "clear"));
  client.mark("turn-2-reply"); // A clear echoes the canceled mark. It must be ignored.
  await waitFor(() => client.hasMark("turn-4-reply"));
  client.mark("turn-4-reply");
  client.stop();
  await client.closed;
  await server.close();
  app = undefined;

  const rows = await sql<{ id: string; channel: string; caller_phone: string; status: string }[]>`
    select id, channel, caller_phone, status from calls where provider_call_id = ${client.callSid}`;
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({
    channel: "phone",
    caller_phone: callerPhone,
    status: "completed",
  });
  const callId = rows[0]?.id ?? "";
  const turns = await sql`select * from turns where call_id = ${callId} order by idx`;
  expect(turns.map((t) => t.role)).toEqual(["agent", "caller", "agent", "caller", "agent"]);
  expect(turns[0]).toMatchObject({
    text: PHONE_DISCLOSURE,
    end_reason: "completed",
    t_playback_start: expect.any(Date),
    t_speech_end: null,
  });
  expect(turns[2]).toMatchObject({
    end_reason: "barge_in",
    interrupted: true,
    t_playback_stop: expect.any(Date),
    t_playback_start: expect.any(Date),
  });
  expect(turns[4]).toMatchObject({ end_reason: "completed", t_playback_start: expect.any(Date) });
  for (const event of client.events) {
    expect(event.streamSid).toBe(client.streamSid);
    if (event.event === "media")
      expect(Buffer.from(event.media.payload, "base64").length).toBe(160);
  }
  const rec = await getRecording(sql, DEMO_TENANT_ID, callId);
  expect(rec).toMatchObject({ storage: "local", storageKey: `${callId}.wav` });
  if (!rec) throw new Error("missing test recording");
  const wav = Buffer.from((await local.read(rec.storageKey)) ?? []);
  expect(wav.toString("ascii", 0, 4)).toBe("RIFF");
  expect(wav.length).toBe(rec.bytes);
  expect(await getRecording(sql, "00000000-0000-4000-8000-000000000002", callId)).toBeNull();
  const summaries = await listCalls(sql, DEMO_TENANT_ID);
  expect(summaries.find((c) => c.id === callId)).toMatchObject({
    channel: "phone",
    callerLastFour: "0100",
  });
  const phone = await collectM1Results(sql, {
    mode: "fake",
    channel: "phone",
    command: "pnpm measure:m3 --mode fake",
  });
  expect(phone.turns.filter((turn) => turn.call_id === callId).map((turn) => turn.channel)).toEqual(
    ["phone", "phone", "phone"],
  );
  expect(resultsFileName(new Date(Date.UTC(2026, 0, 2, 3, 4)), phone.channel)).toBe(
    "m3-phone-turns-20260102-0304.json",
  );
});

it("says goodbye at the maximum length and closes the stream", async () => {
  // A 2 s call: long enough for the disclosure and goodbye under full-suite load (M6).
  const server = await startApp("2");
  const client = await connect(server, sid("CA"), true);
  expect((await client.closed)[0]).toBe(1000);
  expect(client.hasMark("turn-1-goodbye")).toBe(true);
  await server.close();
  app = undefined;
  const [farewell] =
    await sql`select t.text, t.end_reason from turns t join calls c on c.id = t.call_id
    where c.provider_call_id = ${client.callSid} and t.idx = 1`;
  expect(farewell).toEqual({ text: PHONE_TIMEOUT_GOODBYE, end_reason: "completed" });
});

it("rejects an unauthorized start before creating a call", async () => {
  const server = await startApp();
  const client = await connect(server, sid("CA"), false, true);
  expect((await client.closed)[0]).toBe(1008);
  expect(await sql`select id from calls where provider_call_id = ${client.callSid}`).toHaveLength(
    0,
  );
});

it("refuses a stream from a non-local client whose token names no tenant (M6)", async () => {
  // Only the local simulator path may omit the tenant (it then runs as the demo tenant).
  const server = await startApp();
  const callSid = sid("CA");
  const client = await connect(server, callSid, false, false, {
    token: createStreamToken(callSid, callerPhone, secret),
    tenantId: undefined as unknown as string,
  });
  expect((await client.closed)[0]).toBe(1008);
  expect(await sql`select id from calls where provider_call_id = ${callSid}`).toHaveLength(0);
});

it("refuses a pinned calendar date unless the gateway is a local bench gateway", async () => {
  const server = await startApp();
  const client = await connect(server, sid("CA"), false, false, { calendarDate: "2026-12-09" });
  expect((await client.closed)[0]).toBe(1008);
  expect(await sql`select id from calls where provider_call_id = ${client.callSid}`).toHaveLength(
    0,
  );
});

it("finalizes on socket close and marks recording failures on the call", async () => {
  const server = await startApp("10", true);
  const client = await connect(server);
  await waitFor(() => client.hasMark("turn-0-notice"));
  sockets[0]?.close(1000);
  await client.closed;
  await server.close();
  app = undefined;
  const [call] =
    await sql`select id, status, outcome from calls where provider_call_id = ${client.callSid}`;
  expect(call).toMatchObject({ status: "failed", outcome: "error" });
  expect(await getRecording(sql, DEMO_TENANT_ID, String(call?.id))).toBeNull();
});

it("consent: before the disclosure starts, caller audio reaches neither ASR nor the recording", async () => {
  const custom = "You are calling Demo Barbershop. This call is recorded.";
  await sql`update tenants set disclosure_text = ${custom} where id = ${DEMO_TENANT_ID}`;
  try {
    let asrWrites = 0;
    const inner = new FakeAsr({ partialEveryMs: 20, endpointingMs: 40 });
    const asr: AsrProvider = {
      name: inner.name,
      start(events, format) {
        const stream = inner.start(events, format);
        return {
          write: (pcm) => {
            asrWrites += 1;
            stream.write(pcm);
          },
          close: () => stream.close(),
        };
      },
    };
    // A slow first TTS chunk leaves a wide window before the disclosure starts.
    const server = await startApp("10", false, () => ({
      mode: "fake",
      asr,
      llm: new FakeLlm(),
      tts: new FakeTts({ firstChunkDelayMs: 400, msPerChar: 3, chunkMs: 31 }),
    }));
    const client = await connect(server);
    // Speak once the call is set up and ASR is open, but before the
    // disclosure's first audio frame (the TTS takes 400 ms to start).
    await vi.waitFor(async () => {
      const [row] = await sql`select id from calls where provider_call_id = ${client.callSid}`;
      expect(row).toBeDefined();
    });
    await new Promise((r) => setTimeout(r, 100));
    expect(client.events.some((e) => e.event === "media")).toBe(false);
    client.speak();
    client.speak();
    await waitFor(() => client.events.some((e) => e.event === "media"));
    expect(asrWrites).toBe(0);

    const [before] = await sql<{ id: string; disclosed_at: Date | null }[]>`
      select id, disclosed_at from calls where provider_call_id = ${client.callSid}`;
    expect(before?.disclosed_at).toBeNull();
    await waitFor(() => client.hasMark("turn-0-notice"));
    client.mark("turn-0-notice");
    await vi.waitFor(async () => {
      const [row] = await sql<{ disclosed_at: Date | null }[]>`
        select disclosed_at from calls where id = ${before?.id ?? ""}`;
      expect(row?.disclosed_at).toBeInstanceOf(Date);
    });
    client.stop();
    await client.closed;
    await server.close();
    app = undefined;

    const callId = before?.id ?? "";
    const [notice] = await sql<{ text: string }[]>`
      select text from turns where call_id = ${callId} and idx = 0`;
    expect(notice?.text.startsWith(custom)).toBe(true);
    // The caller spoke only before the disclosure: the caller channel is silent.
    const rec = await getRecording(sql, DEMO_TENANT_ID, callId);
    const wav = Buffer.from((await local.read(rec?.storageKey ?? "")) ?? []);
    expect(wav.length).toBeGreaterThan(44);
    let callerPeak = 0;
    let agentPeak = 0;
    for (let i = 44; i + 3 < wav.length; i += 4) {
      callerPeak = Math.max(callerPeak, Math.abs(wav.readInt16LE(i)));
      agentPeak = Math.max(agentPeak, Math.abs(wav.readInt16LE(i + 2)));
    }
    expect(callerPeak).toBe(0);
    expect(agentPeak).toBeGreaterThan(0);
  } finally {
    await sql`update tenants set disclosure_text = default where id = ${DEMO_TENANT_ID}`;
  }
});

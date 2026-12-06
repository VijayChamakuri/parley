import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";
import { createSql, DEMO_TENANT_ID, loadRootEnv, requireDatabaseUrl } from "@parley/db";
import {
  MULAW_FRAME_BYTES,
  MULAW_SAMPLE_RATE,
  MULAW_SILENCE,
  TWILIO_MEDIA_PATH,
  twilioOutgoingSchema,
} from "@parley/shared";
import WebSocket from "ws";
import { encodeMulaw } from "../audio/mulaw";
import { requireBenchGateway, runCalendarDate } from "../bench/calendar";
import { loadConfig, parseMediaConfig } from "../config";
import { createStreamToken } from "../telephony/stream-token";

const FIXTURE = new URL("../../../../sim/audio/haircut-request.wav", import.meta.url);
const FRAME_MS = 20;

function samplesFromWav(wav: Buffer): Int16Array {
  if (
    wav.length < 12 ||
    wav.toString("ascii", 0, 4) !== "RIFF" ||
    wav.toString("ascii", 8, 12) !== "WAVE"
  ) {
    throw new Error("Fixture must be a WAV file");
  }
  let data: Buffer | undefined;
  let validFormat = false;
  for (let offset = 12; offset + 8 <= wav.length; ) {
    const type = wav.toString("ascii", offset, offset + 4);
    const length = wav.readUInt32LE(offset + 4);
    const start = offset + 8;
    const end = start + length;
    if (end > wav.length) throw new Error("Truncated WAV fixture");
    if (type === "fmt " && length >= 16) {
      validFormat =
        wav.readUInt16LE(start) === 1 &&
        wav.readUInt16LE(start + 2) === 1 &&
        wav.readUInt32LE(start + 4) === MULAW_SAMPLE_RATE &&
        wav.readUInt16LE(start + 14) === 16;
    }
    if (type === "data") data = wav.subarray(start, end);
    offset = end + (length % 2);
  }
  if (!validFormat || !data?.length || data.length % 2) {
    throw new Error("Fixture must contain mono 16-bit PCM at 8 kHz");
  }
  return Int16Array.from({ length: data.length / 2 }, (_, i) => data.readInt16LE(i * 2));
}

async function run(): Promise<void> {
  loadRootEnv();
  const secret = parseMediaConfig(process.env);
  if (!secret.success)
    throw new Error(
      "Set TWILIO_STREAM_TOKEN_SECRET to at least 32 characters in the gateway and simulator",
    );
  const { GATEWAY_PORT } = loadConfig(process.env);
  const { values } = parseArgs({ options: { "calendar-date": { type: "string" } } });
  const calendarDate = runCalendarDate(values["calendar-date"], process.env);
  await requireBenchGateway(GATEWAY_PORT, calendarDate);
  console.log(`Calendar date: ${calendarDate ?? "today (not pinned)"}`);
  const audio = encodeMulaw(samplesFromWav(await readFile(FIXTURE)));
  const sid = (prefix: string) => prefix + randomBytes(16).toString("hex");
  const callSid = sid("CA");
  const streamSid = sid("MZ");
  const accountSid = sid("AC");
  // Reserved fictional North American number. Never used to send a text.
  const callerPhone = "+13175550100";
  const socket = new WebSocket(`ws://127.0.0.1:${GATEWAY_PORT}${TWILIO_MEDIA_PATH}`, {
    handshakeTimeout: 5000,
  });
  const opening = once(socket, "open");
  socket.on("error", () => {});
  let closed = false;
  socket.once("close", () => {
    closed = true;
  });
  let sequence = 0;
  const send = (event: string, body: object) => {
    if (socket.readyState !== socket.OPEN)
      throw new Error("The local media socket closed before the call finished");
    socket.send(
      JSON.stringify(
        event === "connected"
          ? { event, ...body }
          : {
              event,
              streamSid,
              sequenceNumber: String(++sequence),
              ...body,
            },
      ),
    );
  };
  let playbackEnd = 0;
  let mediaFrames = 0;
  let marks = 0;
  let clears = 0;
  let greeted = false;
  let replied = false;
  let replyAudio = false;
  const pendingMarks = new Map<string, NodeJS.Timeout>();
  const acknowledge = (name: string) => {
    const timer = pendingMarks.get(name);
    if (timer) clearTimeout(timer);
    pendingMarks.delete(name);
    if (closed || socket.readyState !== socket.OPEN) return;
    send("mark", { mark: { name } });
    if (name === "turn-0-greeting") greeted = true;
    if (name.endsWith("-reply")) replied = true;
  };
  socket.on("message", (raw) => {
    let input: unknown;
    try {
      input = JSON.parse(raw.toString());
    } catch {
      socket.close(1002);
      return;
    }
    const result = twilioOutgoingSchema.safeParse(input);
    if (!result.success || result.data.streamSid !== streamSid) {
      socket.close(1002);
      return;
    }
    const msg = result.data;
    switch (msg.event) {
      case "media":
        mediaFrames++;
        if (greeted) replyAudio = true;
        playbackEnd =
          Math.max(performance.now(), playbackEnd) +
          (Buffer.from(msg.media.payload, "base64").length * 1000) / MULAW_SAMPLE_RATE;
        break;
      case "mark":
        marks++;
        console.log(`Received mark ${msg.mark.name} after ${mediaFrames} outbound media frames`);
        pendingMarks.set(
          msg.mark.name,
          setTimeout(
            () => acknowledge(msg.mark.name),
            Math.max(0, playbackEnd - performance.now()),
          ),
        );
        break;
      case "clear":
        clears++;
        console.log("Received clear");
        playbackEnd = 0;
        for (const name of pendingMarks.keys()) acknowledge(name);
        break;
    }
  });

  let chunk = 0;
  let nextFrame = performance.now();
  const silence = Buffer.alloc(MULAW_FRAME_BYTES, MULAW_SILENCE);
  const sendFrame = async (frame = silence) => {
    const delay = nextFrame - performance.now();
    if (delay > 0) await sleep(delay);
    send("media", {
      media: {
        track: "inbound",
        chunk: String(++chunk),
        timestamp: String((chunk - 1) * FRAME_MS),
        payload: frame.toString("base64"),
      },
    });
    nextFrame = Math.max(nextFrame + FRAME_MS, performance.now());
  };
  const waitWithSilence = async (done: () => boolean, timeoutMs: number, description: string) => {
    const deadline = performance.now() + timeoutMs;
    while (!done() && performance.now() < deadline) await sendFrame();
    if (!done()) throw new Error(`Timed out waiting for ${description}`);
  };

  try {
    await opening;
    send("connected", { protocol: "Call", version: "1.0.0" });
    send("start", {
      start: {
        streamSid,
        callSid,
        accountSid,
        tracks: ["inbound"],
        customParameters: {
          callSid,
          callerPhone,
          token: createStreamToken(callSid, callerPhone, secret.data.TWILIO_STREAM_TOKEN_SECRET),
          ...(calendarDate ? { calendarDate } : {}),
        },
        mediaFormat: { encoding: "audio/x-mulaw", sampleRate: MULAW_SAMPLE_RATE, channels: 1 },
      },
    });
    await waitWithSilence(() => greeted, 15_000, "the disclosure and greeting");
    for (let offset = 0; offset < audio.length; offset += MULAW_FRAME_BYTES) {
      const frame = Buffer.from(silence);
      frame.set(audio.subarray(offset, offset + MULAW_FRAME_BYTES));
      await sendFrame(frame);
    }
    await waitWithSilence(() => replied, 35_000, "the agent reply");
    if (!replyAudio) throw new Error("The phone reply contained no audio");

    const closure = once(socket, "close", { signal: AbortSignal.timeout(5000) });
    send("stop", { stop: { accountSid, callSid } });
    await closure;
    console.log(`Outbound totals: ${mediaFrames} media frames, ${marks} marks, ${clears} clears`);
  } finally {
    for (const timer of pendingMarks.values()) clearTimeout(timer);
    socket.terminate();
  }

  const sql = createSql(requireDatabaseUrl(), { max: 1, connectTimeout: 5 });
  try {
    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline) {
      const [saved] = await sql<
        { id: string; status: string; recorded: boolean; replied: boolean }[]
      >`
        select c.id, c.status, r.id is not null as recorded,
               exists (select 1 from turns t where t.call_id = c.id and t.tenant_id = c.tenant_id
                       and t.role = 'agent' and t.idx > 0 and t.t_playback_start is not null) as replied
        from calls c
        left join recordings r on r.call_id = c.id and r.tenant_id = c.tenant_id
        where c.provider_call_id = ${callSid} and c.channel = 'phone' and c.tenant_id = ${DEMO_TENANT_ID}`;
      if (saved?.status === "failed")
        throw new Error("The gateway marked the simulated call failed");
      if (saved?.status === "completed" && saved.recorded && saved.replied) {
        console.log(
          `Call and recording saved at http://127.0.0.1:${process.env.WEB_PORT || 3100}/calls/${saved.id}`,
        );
        return;
      }
      await sleep(100);
    }
    throw new Error("Timed out waiting for the saved phone turn and recording");
  } finally {
    await sql.end({ timeout: 1 });
  }
}

try {
  await run();
} catch (error) {
  console.error((error as Error).message);
  process.exitCode = 1;
}

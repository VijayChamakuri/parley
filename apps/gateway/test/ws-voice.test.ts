import {
  CLIENT_FRAME_SAMPLES,
  encodeAudioFrame,
  FRAME_KIND_AUDIO,
  MAX_AUDIO_FRAME_BYTES,
  type ServerMessage,
  wsMessageSchema,
} from "@parley/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { WebSocket } from "ws";
import { makeApp } from "./helpers";
import { waitFor } from "./voice-helpers";

const START = {
  type: "session.start",
  audio: { encoding: "pcm_s16le", sampleRate: 16000, channels: 1 },
} as const;

/** Collects everything the server sends on one socket. */
function record(ws: WebSocket) {
  const json: ServerMessage[] = [];
  const audio: Uint8Array[] = [];
  ws.on("message", (data, isBinary) => {
    if (isBinary) audio.push(new Uint8Array(data as Buffer));
    else json.push(wsMessageSchema.parse(JSON.parse(data.toString())) as ServerMessage);
  });
  const of = <T extends ServerMessage["type"]>(type: T) =>
    json.filter((m): m is Extract<ServerMessage, { type: T }> => m.type === type);
  return { json, audio, of };
}

function tone(amplitude: number): Uint8Array {
  const s = new Int16Array(CLIENT_FRAME_SAMPLES);
  for (let i = 0; i < s.length; i++) s[i] = i % 2 === 0 ? amplitude : -amplitude;
  return encodeAudioFrame(s);
}

describe("ws /v1/session voice", () => {
  let t: Awaited<ReturnType<typeof makeApp>>;
  let ws: WebSocket;
  let rec: ReturnType<typeof record>;

  beforeEach(async () => {
    t = await makeApp("postgres://parley:unused@127.0.0.1:1/parley");
    await t.app.ready();
    ws = await t.app.injectWS("/v1/session");
    rec = record(ws);
  });

  afterEach(async () => {
    ws?.terminate();
    await t?.close();
  });

  async function start() {
    ws.send(JSON.stringify(START));
    await waitFor(() => rec.of("session.ready").length === 1, { label: "session.ready" });
  }

  it("answers session.start with session.ready and listening", async () => {
    await start();
    expect(rec.of("session.ready")[0]?.audio).toEqual(START.audio);
    expect(rec.of("state").map((m) => m.state)).toEqual(["listening"]);
  });

  it("rejects a second session.start", async () => {
    await start();
    ws.send(JSON.stringify(START));
    await waitFor(() => rec.of("error").length === 1);
    expect(rec.of("error")[0]?.code).toBe("session_already_started");
    expect(ws.readyState).toBe(ws.OPEN);
  });

  it.each([
    ["unknown frame kind", Uint8Array.from([0x02, 0, 0]), "unknown_frame_kind"],
    [
      "oversize frame",
      new Uint8Array(MAX_AUDIO_FRAME_BYTES + 2).fill(FRAME_KIND_AUDIO),
      "frame_too_large",
    ],
    ["odd-length audio", Uint8Array.from([FRAME_KIND_AUDIO, 1, 2, 3]), "invalid_audio"],
  ])("rejects %s after start and keeps the socket open", async (_label, frame, code) => {
    await start();
    ws.send(frame);
    await waitFor(() => rec.of("error").length === 1, { label: "error" });
    expect(rec.of("error")[0]?.code).toBe(code);
    expect(ws.readyState).toBe(ws.OPEN);

    // A valid frame afterwards is accepted silently.
    ws.send(tone(0));
    ws.send(JSON.stringify({ type: "ping" }));
    await waitFor(() => rec.of("pong").length === 1);
    expect(rec.of("error")).toHaveLength(1);
  });

  it("runs a full turn end to end: caller audio in, agent audio and timings out", async () => {
    await start();
    for (let i = 0; i < 20; i++) ws.send(tone(4000));
    for (let i = 0; i < 30; i++) ws.send(tone(0));
    await waitFor(() => rec.of("turn.timings").length === 1, { label: "turn.timings" });

    expect(rec.of("transcript.final")[0]?.text).toBe("Hi, I'd like to book a haircut.");
    expect(
      rec
        .of("agent.text")
        .map((m) => m.delta)
        .join(""),
    ).toContain("Demo Barbershop");
    expect(rec.audio.length).toBeGreaterThan(0);
    for (const frame of rec.audio) expect(frame[0]).toBe(FRAME_KIND_AUDIO);
    expect(rec.of("state").map((m) => m.state)).toEqual([
      "listening",
      "thinking",
      "speaking",
      "listening",
    ]);

    ws.send(JSON.stringify({ type: "session.end" }));
    await waitFor(() => rec.of("state").at(-1)?.state === "ended", { label: "ended" });
    await waitFor(() => [...t.store.calls.values()][0]?.status === "completed");
    expect(t.store.turns.map((x) => x.role)).toEqual(["caller", "agent"]);
  });

  it("accepts playback.started from the client", async () => {
    await start();
    ws.send(JSON.stringify({ type: "playback.started", turnIdx: 1, clientTime: Date.now() }));
    ws.send(JSON.stringify({ type: "ping" }));
    await waitFor(() => rec.of("pong").length === 1);
    expect(rec.of("error")).toHaveLength(0);
  });
});

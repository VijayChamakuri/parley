import { describe, expect, it } from "vitest";
import {
  isClientMessage,
  parseWsMessage,
  serializeWsMessage,
  type WsMessage,
  wsMessageSchema,
} from "../src";

describe("ws message schema", () => {
  const samples: WsMessage[] = [
    { type: "ping" },
    { type: "ping", id: "abc", clientTime: 1_700_000_000_000 },
    { type: "pong", id: "abc", clientTime: 1, serverTime: 2 },
    { type: "error", code: "invalid_message", message: "nope" },
    {
      type: "session.start",
      audio: { encoding: "pcm_s16le", sampleRate: 16000, channels: 1 },
    },
    { type: "session.end" },
    { type: "playback.started", turnIdx: 1, clientTime: 5 },
    {
      type: "session.ready",
      callId: "00000000-0000-4000-8000-000000000002",
      audio: { encoding: "pcm_s16le", sampleRate: 16000, channels: 1 },
    },
    { type: "state", state: "speaking" },
    { type: "transcript.partial", text: "I'd like" },
    { type: "transcript.final", turnIdx: 0, text: "I'd like a haircut." },
    { type: "agent.text", turnIdx: 1, delta: "Sure" },
    { type: "playback.stop", turnIdx: 1, reason: "barge_in" },
    {
      type: "turn.timings",
      turnIdx: 1,
      interrupted: false,
      endReason: "completed",
      eotTrigger: "silence_timer",
      timings: {
        t_speech_end: 1,
        t_asr_final: 2,
        t_llm_first_token: 3,
        t_tts_first_byte: 4,
        t_playback_start: 5,
      },
      turnLatencyMs: 4,
      stages: { asrMs: 1, llmMs: 1, ttsMs: 1, transportMs: 1 },
      bargeInLatencyMs: null,
      bargeInSource: null,
      toolMs: null,
      fillerSpoken: false,
    },
    {
      type: "turn.timings",
      turnIdx: 3,
      interrupted: true,
      endReason: "barge_in",
      eotTrigger: "speech_final",
      timings: {
        t_speech_end: 1,
        t_asr_final: 2,
        t_llm_first_token: 3,
        t_tts_first_byte: 4,
        t_playback_start: 5,
      },
      turnLatencyMs: 4,
      stages: { asrMs: 1, llmMs: 1, ttsMs: 1, transportMs: 1 },
      bargeInLatencyMs: 400,
      bargeInSource: "partial",
      toolMs: 120,
      fillerSpoken: true,
    },
    { type: "tool.call", turnIdx: 3, name: "book_appointment", ok: true },
  ];

  it.each(samples)("round-trips $type", (message) => {
    const parsed = parseWsMessage(serializeWsMessage(message));
    expect(parsed).toEqual({ ok: true, message });
  });

  it("rejects non-JSON", () => {
    expect(parseWsMessage("not json")).toMatchObject({ ok: false, code: "invalid_json" });
  });

  it.each([
    ["unknown type", { type: "hello" }],
    ["missing type", { id: "x" }],
    ["not an object", 42],
    ["pong without serverTime", { type: "pong" }],
    ["error with unknown code", { type: "error", code: "boom", message: "x" }],
    ["ping with wrong field type", { type: "ping", clientTime: "soon" }],
    [
      "session.start with 48 kHz audio",
      { type: "session.start", audio: { encoding: "pcm_s16le", sampleRate: 48000, channels: 1 } },
    ],
    [
      "session.start with stereo audio",
      { type: "session.start", audio: { encoding: "pcm_s16le", sampleRate: 16000, channels: 2 } },
    ],
    ["session.start without audio", { type: "session.start" }],
    ["state with unknown value", { type: "state", state: "dozing" }],
    ["playback.stop with other reason", { type: "playback.stop", turnIdx: 1, reason: "bored" }],
    [
      "turn.timings with unknown endReason",
      {
        type: "turn.timings",
        turnIdx: 1,
        interrupted: false,
        endReason: "gave_up",
        eotTrigger: null,
        timings: {
          t_speech_end: null,
          t_asr_final: null,
          t_llm_first_token: null,
          t_tts_first_byte: null,
          t_playback_start: null,
        },
        turnLatencyMs: null,
        stages: { asrMs: null, llmMs: null, ttsMs: null, transportMs: null },
        bargeInLatencyMs: null,
        bargeInSource: null,
        toolMs: null,
        fillerSpoken: false,
      },
    ],
  ])("rejects %s", (_label, value) => {
    expect(parseWsMessage(JSON.stringify(value))).toMatchObject({
      ok: false,
      code: "invalid_message",
    });
  });

  it("refuses to serialize an invalid message", () => {
    expect(() => serializeWsMessage({ type: "pong" } as unknown as WsMessage)).toThrow();
  });

  it("strips unknown keys", () => {
    expect(wsMessageSchema.parse({ type: "ping", extra: true })).toEqual({ type: "ping" });
  });

  it("classifies client message types", () => {
    expect(isClientMessage({ type: "ping" })).toBe(true);
    expect(isClientMessage({ type: "session.end" })).toBe(true);
    expect(isClientMessage({ type: "state", state: "listening" })).toBe(false);
  });
});

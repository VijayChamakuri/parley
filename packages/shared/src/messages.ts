import { z } from "zod";
import { turnTimingsSchema } from "./timings";

// Every JSON WebSocket message on /v1/session is one variant of this union,
// discriminated by `type`. Add new variants here before using them anywhere.
// Audio travels separately as binary frames; see audio.ts.

// ---- Shared pieces --------------------------------------------------------

export const AUDIO_ENCODING = "pcm_s16le" as const;
export const AUDIO_SAMPLE_RATE = 16000 as const;
export const AUDIO_CHANNELS = 1 as const;

export const audioFormatSchema = z.object({
  encoding: z.literal(AUDIO_ENCODING),
  sampleRate: z.literal(AUDIO_SAMPLE_RATE),
  channels: z.literal(AUDIO_CHANNELS),
});
export type BrowserAudioFormat = z.infer<typeof audioFormatSchema>;

export const SESSION_STATES = [
  "listening",
  "thinking",
  "speaking",
  "interrupted",
  "ended",
] as const;
export const sessionStateSchema = z.enum(SESSION_STATES);
export type SessionState = (typeof SESSION_STATES)[number];

/** What ended the caller's turn. */
export const EOT_TRIGGERS = ["speech_final", "silence_timer", "utterance_end"] as const;
export const eotTriggerSchema = z.enum(EOT_TRIGGERS);
export type EotTrigger = (typeof EOT_TRIGGERS)[number];

/** Why an agent turn ended. Only barge_in counts as interrupted. */
export const END_REASONS = [
  "completed",
  "barge_in",
  "superseded",
  "provider_error",
  "call_ended",
] as const;
export const endReasonSchema = z.enum(END_REASONS);
export type EndReason = (typeof END_REASONS)[number];

/** What confirmed a barge-in: caller words in a partial, a final, or an end of turn. */
export const BARGE_IN_SOURCES = ["partial", "final", "end_of_turn"] as const;
export const bargeInSourceSchema = z.enum(BARGE_IN_SOURCES);
export type BargeInSource = (typeof BARGE_IN_SOURCES)[number];

// ---- Both directions ------------------------------------------------------

export const pingMessageSchema = z.object({
  type: z.literal("ping"),
  id: z.string().max(64).optional(),
  clientTime: z.number().optional(),
});

export const pongMessageSchema = z.object({
  type: z.literal("pong"),
  id: z.string().max(64).optional(),
  clientTime: z.number().optional(),
  serverTime: z.number(),
});

export const ERROR_CODES = [
  "invalid_json",
  "invalid_message",
  "unsupported_type",
  "binary_not_supported",
  "session_not_started",
  "session_already_started",
  "unknown_frame_kind",
  "frame_too_large",
  "invalid_audio",
  "provider_error",
  "internal_error",
  // M6: the gateway is draining or full, or the session token is missing or invalid.
  "unavailable",
  "unauthorized",
] as const;

export const errorMessageSchema = z.object({
  type: z.literal("error"),
  code: z.enum(ERROR_CODES),
  message: z.string(),
});

// ---- Client to server -----------------------------------------------------

export const sessionStartMessageSchema = z.object({
  type: z.literal("session.start"),
  audio: audioFormatSchema,
  /** Signed by the web app for the signed-in user's tenant (M6); see talk-token.ts. */
  token: z.string().min(1).max(200).optional(),
});

export const sessionEndMessageSchema = z.object({
  type: z.literal("session.end"),
});

/** The client reports when the first agent audio of a turn actually started playing. */
export const playbackStartedMessageSchema = z.object({
  type: z.literal("playback.started"),
  turnIdx: z.number().int().nonnegative(),
  clientTime: z.number(),
});

// ---- Server to client -----------------------------------------------------

export const sessionReadyMessageSchema = z.object({
  type: z.literal("session.ready"),
  callId: z.string().uuid(),
  /** Format of the agent audio frames the server will send. */
  audio: audioFormatSchema,
});

export const stateMessageSchema = z.object({
  type: z.literal("state"),
  state: sessionStateSchema,
});

export const transcriptPartialMessageSchema = z.object({
  type: z.literal("transcript.partial"),
  text: z.string(),
});

export const transcriptFinalMessageSchema = z.object({
  type: z.literal("transcript.final"),
  turnIdx: z.number().int().nonnegative(),
  text: z.string(),
});

export const agentTextMessageSchema = z.object({
  type: z.literal("agent.text"),
  turnIdx: z.number().int().nonnegative(),
  delta: z.string(),
});

/** Barge-in: the client must flush its queued agent audio right now. */
export const playbackStopMessageSchema = z.object({
  type: z.literal("playback.stop"),
  turnIdx: z.number().int().nonnegative(),
  reason: z.literal("barge_in"),
});

const msOrNull = z.number().nullable();

export const turnTimingsMessageSchema = z.object({
  type: z.literal("turn.timings"),
  turnIdx: z.number().int().nonnegative(),
  /** True only when endReason is barge_in. */
  interrupted: z.boolean(),
  endReason: endReasonSchema,
  /** How the caller turn this agent turn answered was ended. */
  eotTrigger: eotTriggerSchema.nullable(),
  timings: turnTimingsSchema,
  /** t_playback_start - t_speech_end. */
  turnLatencyMs: msOrNull,
  /** Waterfall stages, CONTRIBUTING.md section 3. */
  stages: z.object({
    asrMs: msOrNull,
    llmMs: msOrNull,
    ttsMs: msOrNull,
    transportMs: msOrNull,
  }),
  /** Caller speech onset during playback to playback.stop sent. */
  bargeInLatencyMs: msOrNull,
  /** Set exactly when endReason is barge_in. */
  bargeInSource: bargeInSourceSchema.nullable(),
  /** t_tool_end - t_tool_start (first to last tool round), or null if no tool ran. */
  toolMs: msOrNull,
  /** True if the "one moment" filler line was spoken while a tool ran. */
  fillerSpoken: z.boolean(),
});

/** The agent used a tool (for the live view; details live in the dashboard). */
export const toolCallMessageSchema = z.object({
  type: z.literal("tool.call"),
  turnIdx: z.number().int().nonnegative(),
  name: z.string(),
  ok: z.boolean(),
});

// ---- Unions ---------------------------------------------------------------

export const wsMessageSchema = z.discriminatedUnion("type", [
  pingMessageSchema,
  pongMessageSchema,
  errorMessageSchema,
  sessionStartMessageSchema,
  sessionEndMessageSchema,
  playbackStartedMessageSchema,
  sessionReadyMessageSchema,
  stateMessageSchema,
  transcriptPartialMessageSchema,
  transcriptFinalMessageSchema,
  agentTextMessageSchema,
  playbackStopMessageSchema,
  turnTimingsMessageSchema,
  toolCallMessageSchema,
]);

export const CLIENT_MESSAGE_TYPES = [
  "ping",
  "session.start",
  "session.end",
  "playback.started",
] as const;

export type PingMessage = z.infer<typeof pingMessageSchema>;
export type PongMessage = z.infer<typeof pongMessageSchema>;
export type ErrorMessage = z.infer<typeof errorMessageSchema>;
export type ErrorCode = (typeof ERROR_CODES)[number];
export type WsMessage = z.infer<typeof wsMessageSchema>;
export type ClientMessageType = (typeof CLIENT_MESSAGE_TYPES)[number];
export type ClientMessage = Extract<WsMessage, { type: ClientMessageType }>;
export type ServerMessage = Exclude<WsMessage, { type: ClientMessageType }>;
export type TurnTimingsMessage = z.infer<typeof turnTimingsMessageSchema>;

export function isClientMessage(message: WsMessage): message is ClientMessage {
  return (CLIENT_MESSAGE_TYPES as readonly string[]).includes(message.type);
}

/** Parse raw text from the wire. Never throws. */
export function parseWsMessage(
  raw: string,
): { ok: true; message: WsMessage } | { ok: false; code: ErrorCode; error: string } {
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return { ok: false, code: "invalid_json", error: "Message is not valid JSON." };
  }
  const result = wsMessageSchema.safeParse(json);
  if (!result.success) {
    return { ok: false, code: "invalid_message", error: z.prettifyError(result.error) };
  }
  return { ok: true, message: result.data };
}

export function serializeWsMessage(message: WsMessage): string {
  return JSON.stringify(wsMessageSchema.parse(message));
}

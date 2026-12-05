import { z } from "zod";

// Every WebSocket message on /v1/session is one variant of this union,
// discriminated by `type`. Add new variants here before using them anywhere.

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
  "internal_error",
] as const;

export const errorMessageSchema = z.object({
  type: z.literal("error"),
  code: z.enum(ERROR_CODES),
  message: z.string(),
});

export const wsMessageSchema = z.discriminatedUnion("type", [
  pingMessageSchema,
  pongMessageSchema,
  errorMessageSchema,
]);

export type PingMessage = z.infer<typeof pingMessageSchema>;
export type PongMessage = z.infer<typeof pongMessageSchema>;
export type ErrorMessage = z.infer<typeof errorMessageSchema>;
export type ErrorCode = (typeof ERROR_CODES)[number];
export type WsMessage = z.infer<typeof wsMessageSchema>;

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

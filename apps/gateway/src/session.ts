import {
  decodeAudioFrame,
  type ErrorCode,
  encodeAudioFrame,
  isClientMessage,
  parseWsMessage,
  type ServerMessage,
  serializeWsMessage,
} from "@parley/shared";
import type { FastifyBaseLogger } from "fastify";
import type { WebSocket } from "ws";
import type { CallSession, CallSessionOptions } from "./call-session";
import { SessionRefused } from "./lifecycle";
import type { Transport } from "./outbound";

export type CallSessionFactory = (
  transport: Transport,
  log: FastifyBaseLogger,
  phone?: CallSessionOptions["phone"],
  browser?: { tenantId: string },
) => CallSession;

/**
 * Which tenant a browser session runs as (M6): from the token the web app
 * signed for the signed-in user, or null to refuse the session.
 */
export type AuthorizeBrowser = (token: string | undefined) => string | null;

/**
 * One WebSocket connection on /v1/session.
 *
 * JSON messages are validated with the shared schema. Binary frames are
 * accepted only after session.start, only with the audio kind, and only up to
 * MAX_AUDIO_FRAME_BYTES. Anything invalid gets an error message; the socket
 * stays open.
 */
export function handleSession(
  socket: WebSocket,
  log: FastifyBaseLogger,
  makeSession: CallSessionFactory,
  authorize: AuthorizeBrowser,
): void {
  const transport: Transport = {
    sendMessage: (message) => socket.send(serializeWsMessage(message)),
    sendAudio: (frame) => socket.send(encodeAudioFrame(frame), { binary: true }),
    bufferedAmount: () => socket.bufferedAmount,
    isOpen: () => socket.readyState === socket.OPEN,
  };
  const send = (message: ServerMessage) => {
    if (transport.isOpen()) transport.sendMessage(message);
  };
  const sendError = (code: ErrorCode, message: string) => send({ type: "error", code, message });

  let call: CallSession | null = null;

  socket.on("message", (data, isBinary) => {
    if (isBinary) {
      if (!call) {
        sendError("session_not_started", "Send session.start before audio frames.");
        return;
      }
      const bytes = Array.isArray(data)
        ? Buffer.concat(data)
        : data instanceof ArrayBuffer
          ? new Uint8Array(data)
          : data;
      const frame = decodeAudioFrame(bytes);
      if (!frame.ok) {
        sendError(frame.code, frame.error);
        return;
      }
      call.handleAudio(frame.pcm);
      return;
    }

    const parsed = parseWsMessage(data.toString());
    if (!parsed.ok) {
      log.debug({ code: parsed.code }, "rejected ws message");
      sendError(parsed.code, parsed.error);
      return;
    }
    const msg = parsed.message;
    if (!isClientMessage(msg)) {
      sendError("unsupported_type", `Clients may not send '${msg.type}' messages.`);
      return;
    }
    switch (msg.type) {
      case "ping":
        send({ type: "pong", id: msg.id, clientTime: msg.clientTime, serverTime: Date.now() });
        return;
      case "session.start": {
        if (call) {
          sendError("session_already_started", "This connection already has a session.");
          return;
        }
        const tenantId = authorize(msg.token);
        if (tenantId === null) {
          sendError("unauthorized", "Sign in to the dashboard and open /talk again.");
          socket.close(1008, "unauthorized");
          return;
        }
        let session: CallSession;
        try {
          session = makeSession(transport, log, undefined, { tenantId });
        } catch (error) {
          if (!(error instanceof SessionRefused)) throw error;
          sendError("unavailable", error.message);
          socket.close(1013, error.reason);
          return;
        }
        call = session;
        session.start().catch((error: Error) => {
          log.error({ err: error.message }, "failed to start call");
          sendError("internal_error", "Could not start the call.");
          void session.end("failed");
        });
        return;
      }
      case "session.end":
        if (!call) {
          sendError("session_not_started", "No session to end.");
          return;
        }
        void call.end("completed").finally(() => socket.close(1000, "session ended"));
        return;
      case "playback.started":
        call?.onClientPlaybackStarted(msg.turnIdx);
        return;
    }
  });

  socket.on("close", () => {
    void call?.end("completed");
  });
  socket.on("error", (error) => log.warn({ err: error.message }, "ws error"));
}

import { type ErrorCode, parseWsMessage, serializeWsMessage, type WsMessage } from "@parley/shared";
import type { FastifyBaseLogger } from "fastify";
import type { WebSocket } from "ws";

/**
 * One WebSocket session on /v1/session. M0 only answers ping with pong.
 * Invalid input gets an error message; the socket stays open.
 */
export function handleSession(socket: WebSocket, log: FastifyBaseLogger): void {
  const send = (message: WsMessage) => {
    if (socket.readyState === socket.OPEN) socket.send(serializeWsMessage(message));
  };
  const sendError = (code: ErrorCode, message: string) => send({ type: "error", code, message });

  socket.on("message", (data, isBinary) => {
    if (isBinary) {
      sendError("binary_not_supported", "Binary frames are not supported yet.");
      return;
    }
    const parsed = parseWsMessage(data.toString());
    if (!parsed.ok) {
      log.debug({ code: parsed.code }, "rejected ws message");
      sendError(parsed.code, parsed.error);
      return;
    }
    const msg = parsed.message;
    switch (msg.type) {
      case "ping":
        send({ type: "pong", id: msg.id, clientTime: msg.clientTime, serverTime: Date.now() });
        return;
      case "pong":
      case "error":
        sendError("unsupported_type", `Clients may not send '${msg.type}' messages.`);
        return;
    }
  });

  socket.on("error", (error) => log.warn({ err: error }, "ws error"));
}

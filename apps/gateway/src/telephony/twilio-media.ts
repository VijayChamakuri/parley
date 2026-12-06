import { MULAW_SAMPLE_RATE, type TwilioOutgoing, twilioIncomingSchema } from "@parley/shared";
import type { FastifyBaseLogger } from "fastify";
import type { WebSocket } from "ws";
import { WavRecorder } from "../audio/wav-recorder";
import type { CallSession } from "../call-session";
import type { Transport } from "../outbound";
import type { CallSessionFactory } from "../session";
import type { CallStatus } from "../turn-store";
import { verifyStreamToken } from "./stream-token";

interface MediaOptions {
  secret: string;
  maxCallMs: number;
  providerMode: "fake" | "real";
  simulationAllowed: boolean;
  /** PARLEY_BENCH: a local call may pin its calendar date. */
  benchAllowed?: boolean;
  makeSession: CallSessionFactory;
  saveRecording: (
    callId: string,
    tenantId: string,
    recording: ReturnType<WavRecorder["finish"]>,
  ) => Promise<void>;
}

const GOODBYE_WINDOW_MS = 3000;

export function handleTwilioMedia(
  socket: WebSocket,
  log: FastifyBaseLogger,
  options: MediaOptions,
): Promise<void> {
  let connected = false;
  let stream: { sid: string; callSid: string; accountSid: string; recorder: WavRecorder } | null =
    null;
  let call: CallSession | null = null;
  let ready = false;
  let stoppedAt: number | null = null;
  let goodbyeTimer: NodeJS.Timeout | undefined;
  let limitTimer: NodeJS.Timeout | undefined;
  const pending: { audio: Buffer; at: number }[] = [];
  let pendingBytes = 0;

  let resolve = () => {};
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  const handshake = setTimeout(() => finish("failed", 1008), 5000);

  function finish(status: CallStatus, closeCode = 1000): void {
    if (stoppedAt !== null) return;
    stoppedAt = Date.now();
    clearTimeout(handshake);
    clearTimeout(goodbyeTimer);
    clearTimeout(limitTimer);
    pending.length = 0;
    if (socket.readyState === socket.OPEN) socket.close(closeCode);
    void Promise.resolve(call?.end(status))
      .catch(() => log.warn({ callId: call?.callId }, "failed to end phone call"))
      .finally(resolve);
  }

  socket.on("message", (raw, binary) => {
    if (stoppedAt !== null) return;
    const at = Date.now();
    let input: unknown;
    try {
      if (!binary) input = JSON.parse(raw.toString());
    } catch {
      // Handled as an invalid event below.
    }
    const result = twilioIncomingSchema.safeParse(input);
    if (!result.success) return finish("failed", 1008);
    const msg = result.data;
    if (msg.event === "connected") {
      if (stream) return finish("failed", 1008);
      connected = true;
      return;
    }
    if (!connected) return finish("failed", 1008);

    if (msg.event === "start") {
      const { callSid, accountSid, customParameters, streamSid } = msg.start;
      const callerPhone = customParameters.callerPhone ?? null;
      if (
        msg.streamSid !== streamSid ||
        customParameters.callSid !== callSid ||
        !verifyStreamToken(customParameters.token, callSid, callerPhone, options.secret, at)
      ) {
        return finish("failed", 1008);
      }
      if (stream) {
        if (
          stream.sid !== streamSid ||
          stream.callSid !== callSid ||
          stream.accountSid !== accountSid
        ) {
          return finish("failed", 1008);
        }
        return;
      }
      const mode =
        customParameters.simMode ??
        (options.providerMode === "fake" && customParameters.scenario ? "fake" : undefined);
      if (mode && (!options.simulationAllowed || mode !== options.providerMode)) {
        return finish("failed", 1008);
      }
      const calendarDate = customParameters.calendarDate;
      if (calendarDate && !(options.simulationAllowed && options.benchAllowed)) {
        log.warn("refused a pinned calendar date: needs a local call and PARLEY_BENCH=true");
        return finish("failed", 1008);
      }
      const maxCallMs = mode ? Math.min(options.maxCallMs, 90_000) : options.maxCallMs;
      clearTimeout(handshake);
      const recorder = new WavRecorder(at, maxCallMs);
      stream = { sid: streamSid, callSid, accountSid, recorder };
      const isOpen = () => stoppedAt === null && socket.readyState === socket.OPEN;
      const send = (event: TwilioOutgoing) => {
        if (isOpen()) socket.send(JSON.stringify(event));
      };
      const transport: Transport = {
        isOpen,
        bufferedAmount: () => socket.bufferedAmount,
        sendAudio: (frame) => {
          send({
            event: "media",
            streamSid,
            media: { payload: Buffer.from(frame).toString("base64") },
          });
          recorder.append("agent", frame, Date.now());
        },
        sendMessage: (message) => {
          if (message.type !== "playback.stop") return;
          send({ event: "clear", streamSid });
          recorder.clearAgent(Date.now());
        },
        sendPlaybackMark: (name) => send({ event: "mark", streamSid, mark: { name } }),
      };
      try {
        call = options.makeSession(transport, log, {
          providerCallId: callSid,
          callerPhone,
          simulation: mode
            ? {
                mode,
                scenario: mode === "fake" ? customParameters.scenario : undefined,
                fixture: customParameters.fixture,
              }
            : undefined,
          calendarDate,
          finalizeRecording: (callId, tenantId) =>
            options.saveRecording(callId, tenantId, recorder.finish(stoppedAt ?? Date.now())),
          close: finish,
        });
      } catch {
        log.warn("could not construct phone session");
        return finish("failed", 1011);
      }
      const goodbyeWindow = Math.min(GOODBYE_WINDOW_MS, maxCallMs / 2);
      goodbyeTimer = setTimeout(() => call?.sayGoodbye(), maxCallMs - goodbyeWindow);
      limitTimer = setTimeout(() => finish("completed"), maxCallMs);
      void call
        .start()
        .then((claimed) => {
          if (stoppedAt !== null) return;
          if (!claimed) return finish("completed");
          ready = true;
          for (const frame of pending) call?.handleAudio(frame.audio, frame.at);
          pending.length = 0;
        })
        .catch(() => {
          log.warn({ callId: call?.callId }, "failed to start phone call");
          finish("failed", 1011);
        });
      return;
    }

    if (!stream || msg.streamSid !== stream.sid) return finish("failed", 1008);
    switch (msg.event) {
      case "media": {
        const audio = Buffer.from(msg.media.payload, "base64");
        stream.recorder.append("caller", audio, at);
        if (ready) call?.handleAudio(audio, at);
        else if (pendingBytes + audio.length <= MULAW_SAMPLE_RATE) {
          // Keep up to a second while the database and providers start.
          pending.push({ audio, at });
          pendingBytes += audio.length;
        }
        break;
      }
      case "mark":
        call?.onPlaybackMark(msg.mark.name);
        break;
      case "stop":
        if (msg.stop.callSid !== stream.callSid || msg.stop.accountSid !== stream.accountSid) {
          return finish("failed", 1008);
        }
        finish("completed");
        break;
      case "dtmf":
        // Accepted so the stream stays open. Parley does not act on digits.
        break;
    }
  });

  socket.on("close", (code) => finish(code === 1000 || code === 1005 ? "completed" : "failed"));
  socket.on("error", () => finish("failed", 1011));
  return promise;
}

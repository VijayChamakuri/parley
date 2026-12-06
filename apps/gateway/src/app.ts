import { fileURLToPath } from "node:url";
import cors from "@fastify/cors";
import websocket from "@fastify/websocket";
import { createDb, DEMO_TENANT_ID, type Sql, schema } from "@parley/db";
import { TWILIO_MEDIA_PATH, TWILIO_VOICE_PATH } from "@parley/shared";
import Fastify, { type FastifyBaseLogger, type FastifyInstance, LogController } from "fastify";
import type { Logger } from "pino";
import { CallSession, type CallSessionOptions } from "./call-session";
import { type Config, parseMediaConfig, parsePhoneConfig } from "./config";
import { createProviders, createSms } from "./providers/router";
import type { SmsProvider } from "./providers/sms/types";
import type { Providers } from "./providers/types";
import { createRecordingStore, type RecordingStore } from "./recordings/store";
import { type CallSessionFactory, handleSession } from "./session";
import { handleTwilioMedia } from "./telephony/twilio-media";
import { handleTwilioVoice } from "./telephony/twilio-voice";
import { type BookingStore, PgBookingStore } from "./tools/booking-store";
import { PgTurnStore, type TurnStore } from "./turn-store";

// Health probes are polled constantly (the web status page, orchestrators),
// so they stay out of the request log.
const QUIET_PATHS = new Set(["/healthz", "/readyz"]);

/** Every HTTP body names the service so a curl can't mistake another server on the port for us. */
const SERVICE = "parley-gateway";

export interface AppDeps {
  config: Config;
  sql: Sql;
  logger: Logger;
  /** How long /readyz waits for SELECT 1. */
  readyTimeoutMs?: number;
  /** Overrides for voice sessions; tests inject fakes and a memory store here. */
  recordingStore?: RecordingStore;
  sessions?: {
    providers?: () => Providers;
    store?: TurnStore;
    bookings?: BookingStore;
    sms?: SmsProvider;
    options?: Partial<Omit<CallSessionOptions, "providers" | "store" | "transport" | "log">>;
  };
}

export async function buildApp({
  config,
  sql,
  logger,
  readyTimeoutMs = 2000,
  sessions = {},
  recordingStore,
}: AppDeps): Promise<FastifyInstance> {
  const app = Fastify({
    loggerInstance: logger as FastifyBaseLogger,
    logController: new LogController({
      disableRequestLogging: (req) => QUIET_PATHS.has(req.url.split("?")[0] ?? ""),
    }),
  });

  app.addHook("onRequest", async (req, reply) => {
    const route = req.url.split("?")[0];
    if (
      req.headers["cf-connecting-ip"] !== undefined &&
      !/^(?:localhost|127\.0\.0\.1)(?::\d+)?$/i.test(req.headers.host ?? "") &&
      route !== TWILIO_VOICE_PATH &&
      route !== TWILIO_MEDIA_PATH
    ) {
      return reply.code(404).send();
    }
  });

  await app.register(cors, {
    origin: [`http://localhost:${config.WEB_PORT}`, `http://127.0.0.1:${config.WEB_PORT}`],
    methods: ["GET"],
  });
  await app.register(websocket, { options: { maxPayload: 64 * 1024 } });

  app.get("/healthz", async () => ({ service: SERVICE, status: "ok" }));

  app.get("/readyz", async (_req, reply) => {
    try {
      await withTimeout(sql`select 1`, readyTimeoutMs);
      return { service: SERVICE, status: "ok", database: "ok" };
    } catch (error) {
      const { code, message } = error as NodeJS.ErrnoException;
      app.log.warn({ reason: code ?? (message || "unknown") }, "readiness check failed");
      return reply
        .code(503)
        .send({ service: SERVICE, status: "unavailable", database: "unreachable" });
    }
  });

  const db = createDb(sql);
  const store = sessions.store ?? new PgTurnStore(db);
  const bookings = sessions.bookings ?? new PgBookingStore(db);
  const recordings =
    recordingStore ??
    createRecordingStore(
      config.PARLEY_RECORDINGS,
      fileURLToPath(new URL("../../..", import.meta.url)),
      config,
    );
  const sms = sessions.sms ?? createSms(config);
  const makeSession: CallSessionFactory = (transport, log, phone) =>
    new CallSession({
      // Until M5 every call belongs to the demo tenant.
      tenantId: DEMO_TENANT_ID,
      providers: sessions.providers?.() ?? createProviders(config),
      store,
      transport,
      log,
      bargeInMinWords: config.BARGE_IN_MIN_WORDS,
      bargeInOnsetWindowMs: config.BARGE_IN_ONSET_WINDOW_MS,
      tools: { bookings, sms },
      toolFillerMs: config.TOOL_FILLER_MS,
      ...sessions.options,
      phone,
    });

  app.get("/v1/session", { websocket: true }, (socket, req) => {
    handleSession(socket, req.log, makeSession);
  });

  const voiceConfig = parsePhoneConfig(config);
  const mediaConfig = parseMediaConfig(config);
  const reported = new Set<string>();
  const unavailable = (path: string, issues: readonly { path: PropertyKey[] }[]) => {
    if (reported.has(path)) return;
    reported.add(path);
    app.log.warn(
      { variables: issues.map((issue) => issue.path.join(".")) },
      "phone route configuration incomplete",
    );
  };

  await app.register(async (phone) => {
    phone.addContentTypeParser(
      "application/x-www-form-urlencoded",
      { parseAs: "string" },
      (_req, body, done) => done(null, body),
    );
    phone.post(
      TWILIO_VOICE_PATH,
      {
        bodyLimit: 16 * 1024,
        onRequest: async (_req, reply) => {
          if (!voiceConfig.success) {
            unavailable(TWILIO_VOICE_PATH, voiceConfig.error.issues);
            return reply.code(503).send();
          }
        },
      },
      (req, reply) => {
        if (!voiceConfig.success) return reply.code(503).send();
        return handleTwilioVoice(req, reply, voiceConfig.data);
      },
    );
  });

  const activePhoneStreams = new Set<Promise<void>>();
  app.get(
    TWILIO_MEDIA_PATH,
    {
      websocket: true,
      onRequest: async (_req, reply) => {
        if (!mediaConfig.success) {
          unavailable(TWILIO_MEDIA_PATH, mediaConfig.error.issues);
          return reply.code(503).send();
        }
      },
    },
    (socket, req) => {
      if (!mediaConfig.success) {
        socket.close(1008);
        return;
      }
      const stream = handleTwilioMedia(socket, req.log, {
        secret: mediaConfig.data.TWILIO_STREAM_TOKEN_SECRET,
        maxCallMs: config.MAX_CALL_SECONDS * 1000,
        makeSession,
        saveRecording: async (callId, { wav, durationMs }) => {
          const storageKey = `${callId}.wav`;
          await recordings.write(storageKey, wav);
          await db
            .insert(schema.recordings)
            .values({
              tenantId: DEMO_TENANT_ID,
              callId,
              storage: recordings.storage,
              storageKey,
              format: "wav",
              durationMs,
              bytes: wav.byteLength,
            })
            .onConflictDoNothing({ target: schema.recordings.callId });
        },
      });
      activePhoneStreams.add(stream);
      void stream.then(() => activePhoneStreams.delete(stream));
    },
  );
  app.addHook("onClose", async () => {
    await Promise.all(activePhoneStreams);
  });

  return app;
}

function withTimeout<T>(promise: PromiseLike<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out after ${ms} ms`)), ms);
  });
  return Promise.race([Promise.resolve(promise), timeout]).finally(() => clearTimeout(timer));
}

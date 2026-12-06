import { fileURLToPath } from "node:url";
import cors from "@fastify/cors";
import websocket from "@fastify/websocket";
import { createDb, DEMO_TENANT_ID, type Sql, schema, withTenant } from "@parley/db";
import { createRecordingStore, type RecordingStore } from "@parley/recordings";
import { DEMO_TIME_ZONE, TWILIO_MEDIA_PATH, TWILIO_VOICE_PATH } from "@parley/shared";
import Fastify, { type FastifyBaseLogger, type FastifyInstance, LogController } from "fastify";
import type { Logger } from "pino";
import { pinnedNow } from "./bench/calendar";
import { readScenario } from "./bench/scenarios";
import { prepareSimulationTenant, simulationTenantId } from "./bench/sim-tenant";
import { CallSession, type CallSessionOptions } from "./call-session";
import { type Config, parseMediaConfig, parsePhoneConfig } from "./config";
import { createLlm, createProviders, createSms } from "./providers/router";
import { FakeSms } from "./providers/sms/fake";
import type { SmsProvider } from "./providers/sms/types";
import type { Providers } from "./providers/types";
import { type CallSessionFactory, handleSession } from "./session";
import { handleTwilioMedia } from "./telephony/twilio-media";
import { handleTwilioVoice, type ResolveTenant } from "./telephony/twilio-voice";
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
      return {
        service: SERVICE,
        status: "ok",
        database: "ok",
        bench: config.PARLEY_BENCH,
        calendar_date: config.PARLEY_CALENDAR_DATE ?? null,
      };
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
  const sharedLlm =
    config.PARLEY_PROVIDERS === "real" && !sessions.providers ? createLlm(config) : undefined;
  const makeSession: CallSessionFactory = (transport, log, phone) => {
    const simulation = phone?.simulation;
    const scenario =
      simulation?.mode === "fake" && simulation.scenario
        ? readScenario(simulation.scenario)
        : undefined;
    // M5: a simulator call gets its own isolated tenant; a phone call belongs
    // to the tenant that owns the dialled number (resolved by the voice
    // webhook and signed in the stream token); the browser demo and unknown
    // numbers use the demo tenant.
    const tenantId =
      phone && simulation
        ? simulationTenantId(phone.providerCallId)
        : (phone?.tenantId ?? DEMO_TENANT_ID);
    const calendarDate = phone?.calendarDate ?? config.PARLEY_CALENDAR_DATE;
    return new CallSession({
      tenantId,
      providers: sessions.providers?.() ?? createProviders(config, scenario, sharedLlm, log),
      store,
      transport,
      log,
      bargeInMinWords: config.BARGE_IN_MIN_WORDS,
      bargeInOnsetWindowMs: config.BARGE_IN_ONSET_WINDOW_MS,
      tools: { bookings, sms: simulation ? new FakeSms() : sms },
      toolFillerMs: config.TOOL_FILLER_MS,
      templatedAnswers: config.TEMPLATED_AVAILABILITY,
      calendarDate,
      ...sessions.options,
      phone,
      prepareTenant: simulation
        ? () =>
            prepareSimulationTenant(
              db,
              tenantId,
              simulation.fixture === "slot_taken" || scenario?.category === "slot_taken",
              calendarDate ? pinnedNow(calendarDate, DEMO_TIME_ZONE, new Date()) : undefined,
            )
        : undefined,
    });
  };

  app.get("/v1/session", { websocket: true }, (socket, req) => {
    handleSession(socket, req.log, makeSession);
  });

  const resolveTenant: ResolveTenant = async (dialled) => {
    if (dialled) {
      // SECURITY DEFINER lookup: the only tenant read before a tenant is known.
      const [row] = await sql<{ id: string | null }[]>`
        select parley_tenant_for_phone(${dialled}) as id`;
      if (row?.id) return row.id;
    }
    app.log.warn("no tenant owns the dialled number; using the demo tenant");
    return DEMO_TENANT_ID;
  };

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
        return handleTwilioVoice(req, reply, voiceConfig.data, resolveTenant);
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
        providerMode: config.PARLEY_PROVIDERS,
        benchAllowed: config.PARLEY_BENCH,
        simulationAllowed:
          req.headers["cf-connecting-ip"] === undefined &&
          ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(req.socket.remoteAddress ?? ""),
        saveRecording: async (callId, tenantId, { wav, durationMs }) => {
          const storageKey = `${callId}.wav`;
          await recordings.write(storageKey, wav);
          await withTenant(db, tenantId, (tx) =>
            tx
              .insert(schema.recordings)
              .values({
                tenantId,
                callId,
                storage: recordings.storage,
                storageKey,
                format: "wav",
                durationMs,
                bytes: wav.byteLength,
              })
              .onConflictDoNothing({ target: schema.recordings.callId }),
          );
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

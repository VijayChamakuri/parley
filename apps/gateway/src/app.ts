import { fileURLToPath } from "node:url";
import cors from "@fastify/cors";
import websocket from "@fastify/websocket";
import { createDb, DEMO_TENANT_ID, type Sql, schema, withTenant } from "@parley/db";
import { createRecordingStore, type RecordingStore } from "@parley/recordings";
import {
  DEMO_TIME_ZONE,
  TWILIO_MEDIA_PATH,
  TWILIO_VOICE_PATH,
  TWILIO_WHISPER_PATH,
} from "@parley/shared";
import { verifyTalkToken } from "@parley/shared/talk-token";
import Fastify, { type FastifyBaseLogger, type FastifyInstance, LogController } from "fastify";
import type { Logger } from "pino";
import { pinnedCalendarClock } from "./bench/calendar";
import { readScenario } from "./bench/scenarios";
import { prepareSimulationTenant, simulationTenantId } from "./bench/sim-tenant";
import { CallSession, type CallSessionOptions } from "./call-session";
import { type Config, parseMediaConfig, parsePhoneConfig } from "./config";
import { Lifecycle } from "./lifecycle";
import { createLlm, createProviders, createSms } from "./providers/router";
import { FakeSms } from "./providers/sms/fake";
import type { SmsProvider } from "./providers/sms/types";
import type { Providers } from "./providers/types";
import { RetentionSchedule } from "./retention-schedule";
import { type AuthorizeBrowser, type CallSessionFactory, handleSession } from "./session";
import { Telemetry } from "./telemetry/otel";
import {
  FakeTelephony,
  type TelephonyControl,
  TwilioTelephony,
  validWhisperSignature,
  whisperTwiml,
} from "./telephony/control";
import { validTwilioSignature } from "./telephony/signature";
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
  /** Live-call control for warm transfer; defaults from PARLEY_TELEPHONY. */
  telephony?: TelephonyControl;
  /** OpenTelemetry (OTEL_ENABLED); disabled unless given. */
  telemetry?: Telemetry;
}

declare module "fastify" {
  interface FastifyInstance {
    /** Active calls, capacity and drain state (M6). */
    lifecycle: Lifecycle;
    telemetry: Telemetry;
  }
}

/** The telephony control PARLEY_TELEPHONY selects: fake (default) or Twilio (paid account). */
export function createTelephony(config: Config): TelephonyControl {
  if (config.PARLEY_TELEPHONY !== "twilio") return new FakeTelephony();
  return new TwilioTelephony({
    accountSid: config.TWILIO_ACCOUNT_SID ?? "",
    authToken: config.TWILIO_AUTH_TOKEN ?? "",
    publicBaseUrl: config.PUBLIC_BASE_URL ?? "",
    whisperSecret: config.TWILIO_STREAM_TOKEN_SECRET ?? "",
  });
}

export async function buildApp({
  config,
  sql,
  logger,
  readyTimeoutMs = 2000,
  sessions = {},
  recordingStore,
  telephony = createTelephony(config),
  telemetry = Telemetry.disabled(),
}: AppDeps): Promise<FastifyInstance> {
  const gatewayStartedAt = Date.now();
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
      route !== TWILIO_MEDIA_PATH &&
      route !== TWILIO_WHISPER_PATH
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

  const lifecycle = new Lifecycle(config.MAX_CONCURRENT_CALLS);
  app.decorate("lifecycle", lifecycle);
  app.decorate("telemetry", telemetry);
  app.addHook("onClose", async () => lifecycle.close());

  app.get("/readyz", async (_req, reply) => {
    const calls = {
      draining: lifecycle.draining,
      active_calls: lifecycle.active.size,
      max_concurrent_calls: lifecycle.maxConcurrentCalls,
    };
    // Draining (M6): not ready for new calls, though the process still serves.
    if (lifecycle.draining) {
      return reply.code(503).send({ service: SERVICE, status: "draining", ...calls });
    }
    try {
      await withTimeout(sql`select 1`, readyTimeoutMs);
      return {
        service: SERVICE,
        status: "ok",
        database: "ok",
        bench: config.PARLEY_BENCH,
        calendar_date: config.PARLEY_CALENDAR_DATE ?? null,
        ...(config.PARLEY_BENCH ? { calendar_time: config.PARLEY_CALENDAR_TIME } : {}),
        ...calls,
      };
    } catch (error) {
      const { code, message } = error as NodeJS.ErrnoException;
      app.log.warn({ reason: code ?? (message || "unknown") }, "readiness check failed");
      return reply
        .code(503)
        .send({ service: SERVICE, status: "unavailable", database: "unreachable", ...calls });
    }
  });

  // The load test reads event-loop lag, CPU and memory here (bench gateways only).
  if (config.PARLEY_BENCH) {
    app.get("/internal/runtime", async () => ({ service: SERVICE, ...lifecycle.runtime() }));
  }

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
  const makeSession: CallSessionFactory = (transport, log, phone, browser) => {
    // Capacity and drain (M6): a phone call past the limit, or while draining,
    // goes to voicemail; a browser session is refused (throws SessionRefused).
    const voicemailOnly = lifecycle.admit(phone ? "phone" : "browser") ?? undefined;
    const simulation = phone?.simulation;
    const scenario =
      simulation?.mode === "fake" && simulation.scenario
        ? readScenario(simulation.scenario)
        : undefined;
    // M5: a simulator call gets its own isolated tenant; a phone call belongs
    // to the tenant that owns the dialled number (resolved by the voice
    // webhook and signed in the stream token). M6: a browser session runs as
    // the signed-in user's tenant (talk token); only local token-path calls
    // without a tenant use the demo tenant.
    const tenantId =
      phone && simulation
        ? simulationTenantId(phone.providerCallId)
        : (phone?.tenantId ?? browser?.tenantId ?? DEMO_TENANT_ID);
    const calendarDate = phone?.calendarDate ?? config.PARLEY_CALENDAR_DATE;
    const calendarNow = calendarDate
      ? pinnedCalendarClock(calendarDate, config.PARLEY_CALENDAR_TIME, gatewayStartedAt)
      : undefined;
    const session: CallSession = new CallSession({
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
      calendarNow,
      voicemailMaxMs: config.VOICEMAIL_MAX_SECONDS * 1000,
      llmTimeoutMs: config.LLM_TIMEOUT_MS,
      earlyToolStart: config.EARLY_TOOL_START,
      speculativeLlm: config.SPECULATIVE_LLM,
      earlyClause: config.EARLY_CLAUSE,
      templateHoldMs: config.TEMPLATE_HOLD_MS,
      fillerTiming: config.FILLER_TIMING,
      telephony,
      telemetry: telemetry.forCall({
        tenantId,
        channel: phone ? (simulation ? "sim" : "phone") : "browser",
      }),
      ...sessions.options,
      voicemailOnly,
      onEnded: () => lifecycle.ended(session),
      phone,
      prepareTenant: simulation
        ? () =>
            prepareSimulationTenant(
              db,
              tenantId,
              simulation.fixture === "slot_taken" || scenario?.category === "slot_taken",
              calendarNow?.(DEMO_TIME_ZONE, Date.now()),
            )
        : undefined,
    });
    lifecycle.track(session);
    return session;
  };

  // M6: /talk sessions carry a token the web app signed for the signed-in
  // user's tenant. Without TALK_TOKEN_SECRET a development gateway keeps the
  // demo tenant (loopback only); production refuses.
  const authorizeBrowser: AuthorizeBrowser = (token) => {
    const secret = config.TALK_TOKEN_SECRET;
    if (secret) return token ? verifyTalkToken(token, secret) : null;
    return config.PARLEY_ENV === "production" ? null : DEMO_TENANT_ID;
  };
  if (!config.TALK_TOKEN_SECRET) {
    app.log.warn(
      config.PARLEY_ENV === "production"
        ? "TALK_TOKEN_SECRET is not set: browser /talk sessions are refused"
        : "TALK_TOKEN_SECRET is not set: browser /talk sessions run as the demo tenant",
    );
  }

  app.get("/v1/session", { websocket: true }, (socket, req) => {
    handleSession(socket, req.log, makeSession, authorizeBrowser);
  });

  const resolveTenant: ResolveTenant = async (dialled) => {
    if (dialled) {
      // SECURITY DEFINER lookup: the only tenant read before a tenant is known.
      const [row] = await sql<{ id: string | null }[]>`
        select parley_tenant_for_phone(${dialled}) as id`;
      if (row?.id) return row.id;
    }
    // M6: a number no tenant owns is rejected, except on a local bench gateway.
    if (config.PARLEY_BENCH) return DEMO_TENANT_ID;
    app.log.warn("no tenant owns the dialled number; rejecting the call");
    return null;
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
    // Warm transfer (M6): Twilio fetches the one-line whisper for the staff
    // member here. Twilio signs the request; the text carries our signature,
    // so this route only ever speaks what the gateway asked for.
    phone.post(TWILIO_WHISPER_PATH, { bodyLimit: 16 * 1024 }, (req, reply) => {
      if (!voiceConfig.success) return reply.code(503).send();
      const fields = new Map(new URLSearchParams(typeof req.body === "string" ? req.body : ""));
      const signature = req.headers["x-twilio-signature"];
      const url = voiceConfig.data.PUBLIC_BASE_URL + req.raw.url;
      if (
        typeof signature !== "string" ||
        !validTwilioSignature(url, fields, signature, voiceConfig.data.TWILIO_AUTH_TOKEN)
      ) {
        return reply.code(403).send();
      }
      const query = new URL(req.raw.url ?? "", "http://x").searchParams;
      const summary = query.get("summary") ?? "";
      const sig = query.get("sig") ?? "";
      if (
        !summary ||
        !validWhisperSignature(summary, sig, voiceConfig.data.TWILIO_STREAM_TOKEN_SECRET)
      ) {
        return reply.code(403).send();
      }
      return reply
        .type("text/xml; charset=utf-8")
        .header("Cache-Control", "no-store")
        .send(whisperTwiml(summary));
    });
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

  if (config.RETENTION_SCHEDULE) {
    const schedule = new RetentionSchedule(sql, recordings, app.log);
    schedule.start();
    app.addHook("onClose", () => schedule.stop());
  }

  return app;
}

function withTimeout<T>(promise: PromiseLike<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out after ${ms} ms`)), ms);
  });
  return Promise.race([Promise.resolve(promise), timeout]).finally(() => clearTimeout(timer));
}

import cors from "@fastify/cors";
import websocket from "@fastify/websocket";
import { createDb, DEMO_TENANT_ID, type Sql } from "@parley/db";
import Fastify, { type FastifyBaseLogger, type FastifyInstance, LogController } from "fastify";
import type { Logger } from "pino";
import { CallSession, type CallSessionOptions } from "./call-session";
import type { Config } from "./config";
import { createProviders, createSms } from "./providers/router";
import type { SmsProvider } from "./providers/sms/types";
import type { Providers } from "./providers/types";
import { type CallSessionFactory, handleSession } from "./session";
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
}: AppDeps): Promise<FastifyInstance> {
  const app = Fastify({
    loggerInstance: logger as FastifyBaseLogger,
    logController: new LogController({
      disableRequestLogging: (req) => QUIET_PATHS.has(req.url.split("?")[0] ?? ""),
    }),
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

  const store = sessions.store ?? new PgTurnStore(createDb(sql));
  const bookings = sessions.bookings ?? new PgBookingStore(createDb(sql));
  const sms = sessions.sms ?? createSms(config);
  const makeSession: CallSessionFactory = (transport, log) =>
    new CallSession({
      // M1 has no auth: every browser session belongs to the demo tenant.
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
    });

  app.get("/v1/session", { websocket: true }, (socket, req) => {
    handleSession(socket, req.log, makeSession);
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

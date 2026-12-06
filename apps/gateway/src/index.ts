import { createSql, loadRootEnv } from "@parley/db";
import { buildApp } from "./app";
import { ConfigError, loadConfig } from "./config";
import { createLogger } from "./logger";
import { Telemetry } from "./telemetry/otel";

loadRootEnv();

let config: ReturnType<typeof loadConfig>;
try {
  config = loadConfig();
} catch (error) {
  if (error instanceof ConfigError) {
    console.error(error.message);
    process.exit(1);
  }
  throw error;
}

const logger = createLogger(config.LOG_LEVEL);
const sql = createSql(config.DATABASE_URL_APP);
const telemetry = Telemetry.create(config);
if (telemetry.enabled) {
  logger.info({ endpoint: config.OTEL_EXPORTER_OTLP_ENDPOINT }, "OpenTelemetry export on");
}
const app = await buildApp({ config, sql, logger, telemetry });

// Graceful drain (M6, ADR 0011): the first SIGTERM or SIGINT stops new calls
// (readyz 503, phone calls to voicemail, browser sessions refused), lets
// active calls finish for DRAIN_TIMEOUT_MS, says the goodbye line on any still
// open, waits for recordings and call rows, then exits 0. A second signal
// exits at once with status 1.
let draining = false;
async function shutdown(signal: string) {
  if (draining) {
    logger.warn({ signal }, "second signal: exiting now");
    process.exit(1);
  }
  draining = true;
  telemetry.drainStarted();
  logger.info({ signal, drainTimeoutMs: config.DRAIN_TIMEOUT_MS }, "shutting down");
  try {
    const result = await app.lifecycle.drain(config.DRAIN_TIMEOUT_MS, app.log);
    logger.info(result, "drained");
    await app.close();
    await sql.end({ timeout: 5 });
    await telemetry.shutdown();
  } catch (error) {
    logger.error({ err: (error as Error).message }, "drain failed");
    process.exit(1);
  }
  process.exit(0);
}
process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));

try {
  await app.listen({ host: config.GATEWAY_HOST, port: config.GATEWAY_PORT });
} catch (error) {
  if ((error as NodeJS.ErrnoException).code === "EADDRINUSE") {
    logger.fatal(
      `Port ${config.GATEWAY_PORT} is already in use. Stop the other process or set GATEWAY_PORT in .env.`,
    );
  } else {
    logger.fatal({ err: error }, "gateway failed to start");
  }
  await sql.end({ timeout: 1 });
  process.exit(1);
}

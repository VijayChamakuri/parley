import { createSql, loadRootEnv } from "@parley/db";
import { buildApp } from "./app";
import { ConfigError, loadConfig } from "./config";
import { createLogger } from "./logger";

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
const app = await buildApp({ config, sql, logger });

let closing = false;
async function shutdown(signal: string) {
  if (closing) return;
  closing = true;
  logger.info({ signal }, "shutting down");
  await app.close();
  await sql.end({ timeout: 5 });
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

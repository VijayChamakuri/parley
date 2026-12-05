import { createSql, requireDatabaseUrl } from "@parley/db";
import { buildApp } from "../src/app";
import { loadConfig } from "../src/config";
import { createLogger } from "../src/logger";

export async function makeApp(databaseUrl = requireDatabaseUrl()) {
  const config = loadConfig({ DATABASE_URL: databaseUrl, PARLEY_ENV: "test" });
  const sql = createSql(databaseUrl, { max: 1, connectTimeout: 2 });
  const app = await buildApp({ config, sql, logger: createLogger("silent"), readyTimeoutMs: 3000 });
  return {
    app,
    close: async () => {
      await app.close();
      await sql.end({ timeout: 1 });
    },
  };
}

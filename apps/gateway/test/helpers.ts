import { createSql, requireDatabaseUrl } from "@parley/db";
import { type AppDeps, buildApp } from "../src/app";
import { loadConfig } from "../src/config";
import { createLogger } from "../src/logger";
import { FakeAsr, FakeLlm, FakeTts } from "../src/providers/fake";
import { FakeSms } from "../src/providers/sms/fake";
import { MemoryBookingStore } from "../src/tools/booking-store";
import { MemoryTurnStore } from "../src/turn-store";

/** App with fake providers and an in-memory turn store unless overridden. */
export async function makeApp(
  databaseUrl = requireDatabaseUrl(),
  sessions: AppDeps["sessions"] = {},
  env: Record<string, string> = {},
) {
  const config = loadConfig({ DATABASE_URL_APP: databaseUrl, PARLEY_ENV: "test", ...env });
  const sql = createSql(databaseUrl, { max: 1, connectTimeout: 2 });
  const store = new MemoryTurnStore();
  const app = await buildApp({
    config,
    sql,
    logger: createLogger("silent"),
    readyTimeoutMs: 3000,
    sessions: {
      providers: () => ({
        mode: "fake",
        asr: new FakeAsr(),
        llm: new FakeLlm(),
        tts: new FakeTts({ msPerChar: 5 }),
      }),
      bookings: new MemoryBookingStore(),
      sms: new FakeSms(),
      options: { playbackTailMs: 0 },
      ...sessions,
      store,
    },
  });
  return {
    app,
    store,
    close: async () => {
      await app.close();
      await sql.end({ timeout: 1 });
    },
  };
}

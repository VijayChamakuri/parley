import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { createRecordingStore, type RecordingStore } from "@parley/recordings";
import { createSql } from "../client";
import { loadRootEnv, requireDatabaseUrl } from "../env";
import { type RecordingStorage, runRetentionLocked, type TenantPurge } from "../retention";

// pnpm retention:run [--dry-run]
// Deletes each tenant's calls older than its retention_days, with their
// turns, recordings (rows and files) and texts, and bookings that ended
// before the cutoff. One audit row per tenant. See docs/retention.md.
// Runs as the owner role (DATABASE_URL): it has to list every tenant.

loadRootEnv();
const { values } = parseArgs({ options: { "dry-run": { type: "boolean", default: false } } });
const dryRun = values["dry-run"] ?? false;
const root = fileURLToPath(new URL("../../../..", import.meta.url));
const stores = new Map<RecordingStorage, RecordingStore>();

const sql = createSql(requireDatabaseUrl(), { max: 2 });
try {
  const results = await runRetentionLocked(sql, {
    dryRun,
    deleteFile: async (storage, key) => {
      let store = stores.get(storage);
      if (!store) {
        store = createRecordingStore(storage, root, process.env);
        stores.set(storage, store);
      }
      await store.delete(key);
    },
  });
  if (results === null) {
    console.log(
      "Retention is already running in another process (advisory lock held); nothing done.",
    );
  } else {
    report(results);
  }
} catch (error) {
  console.error(`Retention failed: ${(error as Error).message}`);
  process.exitCode = 1;
} finally {
  await sql.end();
}

function report(results: TenantPurge[]): void {
  console.log(
    `Retention ${dryRun ? "dry run (nothing deleted)" : "run"}: ${results.length} tenants`,
  );
  for (const r of results) {
    console.log(
      `  ${r.tenantId}: retention ${r.retentionDays} days, cutoff ${r.cutoff.toISOString()}: ` +
        `${r.calls} calls, ${r.turns} turns, ${r.recordings} recordings, ${r.sms} texts, ` +
        `${r.bookingsUnlinked} bookings unlinked, ${r.oldBookings} old bookings` +
        (r.filesFailed ? `, ${r.filesFailed} recording files NOT deleted` : ""),
    );
  }
  if (results.some((r) => r.filesFailed > 0)) process.exitCode = 1;
}

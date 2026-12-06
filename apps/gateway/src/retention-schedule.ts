import { runRetentionLocked, type Sql } from "@parley/db";
import type { RecordingStore } from "@parley/recordings";
import type { FastifyBaseLogger } from "fastify";

// RETENTION_SCHEDULE=true (M6, ADR 0011): the gateway runs the retention purge
// once a day in-process, as the app role. A Postgres advisory lock makes sure
// two gateway processes never run it at the same time; the one that loses
// skips that day's run. pnpm retention:run still works by hand.

export const RETENTION_INTERVAL_MS = 24 * 60 * 60 * 1000;
/** First run shortly after start, not at once, so startup stays quick. */
export const RETENTION_FIRST_RUN_MS = 60_000;

export class RetentionSchedule {
  private timer: NodeJS.Timeout | null = null;
  private running: Promise<void> | null = null;

  constructor(
    private readonly sql: Sql,
    private readonly recordings: RecordingStore,
    private readonly log: FastifyBaseLogger,
    private readonly intervalMs = RETENTION_INTERVAL_MS,
    private readonly firstRunMs = RETENTION_FIRST_RUN_MS,
  ) {}

  start(): void {
    if (this.timer) return;
    this.timer = setTimeout(() => this.tick(), this.firstRunMs);
    this.timer.unref();
  }

  async stop(): Promise<void> {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    await this.running;
  }

  /** One locked run. Returns "skipped" when another process holds the lock. */
  async runOnce(now = new Date()): Promise<"ran" | "skipped" | "failed"> {
    try {
      const results = await runRetentionLocked(this.sql, {
        now,
        dryRun: false,
        deleteFile: async (_storage, key) => this.recordings.delete(key),
      });
      if (results === null) {
        this.log.info("retention skipped: another process holds the lock");
        return "skipped";
      }
      this.log.info(
        {
          tenants: results.length,
          calls: results.reduce((n, r) => n + r.calls, 0),
          filesFailed: results.reduce((n, r) => n + r.filesFailed, 0),
        },
        "retention run",
      );
      return "ran";
    } catch (error) {
      this.log.warn({ err: (error as Error).message }, "retention run failed");
      return "failed";
    }
  }

  private tick(): void {
    this.running = this.runOnce().then(() => undefined);
    void this.running.finally(() => {
      this.running = null;
      if (this.timer === null) return;
      this.timer = setTimeout(() => this.tick(), this.intervalMs);
      this.timer.unref();
    });
  }
}

import { monitorEventLoopDelay } from "node:perf_hooks";
import type { FastifyBaseLogger } from "fastify";
import type { CallSession } from "./call-session";
import type { VoicemailReason } from "./turn-store";

// The gateway's own lifecycle (M6, ADR 0011): how many calls are active,
// whether it is draining, and what a new call gets. Phone calls past
// MAX_CONCURRENT_CALLS, or arriving while draining, go to voicemail; browser
// sessions are refused with a clear message.

export class SessionRefused extends Error {
  override name = "SessionRefused";
  constructor(readonly reason: "draining" | "over_capacity") {
    super(
      reason === "draining"
        ? "The gateway is shutting down and is not taking new calls. Try again in a minute."
        : "All lines are busy. Try again in a minute.",
    );
  }
}

export interface LifecycleCounts {
  overCapacity: number;
  drainVoicemails: number;
  refused: number;
}

/** Drain results, for the log and the exit decision. */
export interface DrainResult {
  finishedOnTheirOwn: number;
  saidGoodbye: number;
  forced: number;
}

export class Lifecycle {
  readonly active = new Set<CallSession>();
  draining = false;
  readonly counts: LifecycleCounts = { overCapacity: 0, drainVoicemails: 0, refused: 0 };
  private readonly loopDelay = monitorEventLoopDelay({ resolution: 10 });
  private lastCpu = process.cpuUsage();
  private lastCpuAt = process.hrtime.bigint();
  private readonly waiters = new Set<() => void>();

  constructor(readonly maxConcurrentCalls: number) {
    this.loopDelay.enable();
  }

  /** What a new call gets: a normal call, voicemail only, or (browser) refusal. */
  admit(kind: "phone" | "browser"): VoicemailReason | null {
    const reason: "draining" | "over_capacity" | null = this.draining
      ? "draining"
      : this.active.size >= this.maxConcurrentCalls
        ? "over_capacity"
        : null;
    if (reason === null) return null;
    if (kind === "browser") {
      this.counts.refused += 1;
      throw new SessionRefused(reason);
    }
    if (reason === "draining") this.counts.drainVoicemails += 1;
    else this.counts.overCapacity += 1;
    return reason;
  }

  track(session: CallSession): void {
    this.active.add(session);
  }

  ended(session: CallSession): void {
    this.active.delete(session);
    for (const wake of this.waiters) wake();
  }

  private async waitForIdle(deadline: number): Promise<boolean> {
    while (this.active.size > 0) {
      const left = deadline - Date.now();
      if (left <= 0) return false;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(done, left);
        function done() {
          clearTimeout(timer);
          resolve();
        }
        this.waiters.add(done);
      });
      this.waiters.clear();
    }
    return true;
  }

  /**
   * Stop taking calls, let active ones finish for up to timeoutMs, then say
   * the goodbye line on any still open and wait for them to close (recordings
   * and call rows are written as each call ends). Anything still open after
   * the grace period is ended without a goodbye.
   */
  async drain(timeoutMs: number, log: FastifyBaseLogger, graceMs = 15_000): Promise<DrainResult> {
    this.draining = true;
    const atStart = this.active.size;
    log.info({ activeCalls: atStart, timeoutMs }, "draining");
    await this.waitForIdle(Date.now() + timeoutMs);
    const open = [...this.active];
    for (const session of open) session.sayGoodbye();
    if (open.length > 0) log.info({ activeCalls: open.length }, "drain timeout: saying goodbye");
    await this.waitForIdle(Date.now() + graceMs);
    const stuck = [...this.active];
    await Promise.allSettled(stuck.map((s) => s.end("completed")));
    return {
      finishedOnTheirOwn: atStart - open.length,
      saidGoodbye: open.length - stuck.length,
      forced: stuck.length,
    };
  }

  /** Event-loop lag, CPU and memory since the last call (load test, PARLEY_BENCH only). */
  runtime() {
    const now = process.hrtime.bigint();
    const cpu = process.cpuUsage(this.lastCpu);
    const wallUs = Number(now - this.lastCpuAt) / 1000;
    this.lastCpu = process.cpuUsage();
    this.lastCpuAt = now;
    const ns = (v: number) => Math.round((v / 1e6) * 100) / 100;
    const sample = {
      event_loop_lag_p99_ms: ns(this.loopDelay.percentile(99)),
      event_loop_lag_max_ms: ns(this.loopDelay.max),
      cpu_percent: wallUs > 0 ? Math.round(((cpu.user + cpu.system) / wallUs) * 1000) / 10 : 0,
      rss_mb: Math.round((process.memoryUsage().rss / 1024 / 1024) * 10) / 10,
      active_calls: this.active.size,
    };
    this.loopDelay.reset();
    return sample;
  }

  close(): void {
    this.loopDelay.disable();
  }
}

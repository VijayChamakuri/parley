import { calendarDateSchema, DEFAULT_BENCH_CALENDAR_DATE, zonedToUtc } from "@parley/shared";

/**
 * Start the pinned clock in the tenant's time zone and add the gateway's
 * elapsed time. The tool and prompt clocks share this same starting point.
 */
export function pinnedCalendarClock(date: string, time: string, gatewayStartedAt: number) {
  return (timeZone: string, now: number): Date => {
    const wall = zonedToUtc(date, time, timeZone);
    return new Date(wall.getTime() + Math.max(0, now - gatewayStartedAt));
  };
}

/**
 * The date a local run pins: the flag, else PARLEY_CALENDAR_DATE, else
 * DEFAULT_BENCH_CALENDAR_DATE. "today" pins nothing (the real date). An empty
 * value (PARLEY_CALENDAR_DATE= in .env) counts as unset.
 */
export function runCalendarDate(flag: string | undefined, env: NodeJS.ProcessEnv): string | null {
  const chosen = flag || env.PARLEY_CALENDAR_DATE || DEFAULT_BENCH_CALENDAR_DATE;
  if (chosen === "today") return null;
  const parsed = calendarDateSchema.safeParse(chosen);
  if (!parsed.success) throw new Error("--calendar-date must be YYYY-MM-DD or today");
  return parsed.data;
}

/** A pinned date needs a gateway started with PARLEY_BENCH=true; say so before calling. */
export async function requireBenchGateway(port: number, date: string | null): Promise<void> {
  if (date === null) return;
  const url = `http://127.0.0.1:${port}/readyz`;
  let bench = false;
  try {
    const body = (await (await fetch(url, { signal: AbortSignal.timeout(3000) })).json()) as {
      bench?: unknown;
    };
    bench = body.bench === true;
  } catch {
    throw new Error(`${url} is not ready`);
  }
  if (!bench) {
    throw new Error(
      `The gateway on port ${port} was not started with PARLEY_BENCH=true, so it refuses the pinned calendar date ${date}. Restart it with PARLEY_BENCH=true, or pass --calendar-date today to use the real date.`,
    );
  }
}

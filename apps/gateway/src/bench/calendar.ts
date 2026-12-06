import {
  calendarDateSchema,
  DEFAULT_BENCH_CALENDAR_DATE,
  localTime,
  zonedToUtc,
} from "@parley/shared";

/**
 * The calendar clock of a bench call (PARLEY_CALENDAR_DATE): the pinned date
 * at the current local wall-clock time in the tenant's zone. Only tools and
 * the per-turn system context read it; latency timestamps keep the real clock.
 */
export function pinnedNow(date: string, timeZone: string, now: Date): Date {
  const wall = zonedToUtc(date, localTime(now, timeZone), timeZone);
  return new Date(wall.getTime() + (now.getTime() % 60_000));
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

import {
  addDays,
  type BusinessConfig,
  minutesOf,
  timeOfMinutes,
  weekdayOf,
  zonedToUtc,
} from "@parley/shared";

export interface Busy {
  startAt: Date;
  endAt: Date;
}

/** UTC bounds of a local calendar day. */
export function localDayBounds(date: string, timeZone: string): { from: Date; to: Date } {
  return {
    from: zonedToUtc(date, "00:00", timeZone),
    to: zonedToUtc(addDays(date, 1), "00:00", timeZone),
  };
}

/**
 * Free start times ("HH:MM", local) on a date for a service of the given
 * length. Starts are every slotMinutes from each opening time; a slot must
 * end by closing time, must not overlap a busy interval, and must not start
 * at or before `now`.
 */
export function freeSlots(o: {
  config: BusinessConfig;
  timeZone: string;
  date: string;
  durationMinutes: number;
  busy: Busy[];
  now: Date;
}): string[] {
  const intervals = o.config.weeklyHours[weekdayOf(o.date)];
  const out: string[] = [];
  for (const { open, close } of intervals) {
    for (
      let m = minutesOf(open);
      m + o.durationMinutes <= minutesOf(close);
      m += o.config.slotMinutes
    ) {
      const time = timeOfMinutes(m);
      const start = zonedToUtc(o.date, time, o.timeZone);
      const end = new Date(start.getTime() + o.durationMinutes * 60_000);
      if (start <= o.now) continue;
      if (o.busy.some((b) => b.startAt < end && start < b.endAt)) continue;
      out.push(time);
    }
  }
  return out;
}

/** True if [time, time + duration) fits inside one of the day's open intervals. */
export function withinHours(
  config: BusinessConfig,
  date: string,
  time: string,
  durationMinutes: number,
): boolean {
  const start = minutesOf(time);
  return config.weeklyHours[weekdayOf(date)].some(
    (i) => start >= minutesOf(i.open) && start + durationMinutes <= minutesOf(i.close),
  );
}

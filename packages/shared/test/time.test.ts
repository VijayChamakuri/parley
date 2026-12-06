import { describe, expect, it } from "vitest";
import {
  addDays,
  isValidTimeZone,
  localDate,
  localTime,
  spokenTime,
  weekdayOf,
  zonedToUtc,
} from "../src";

const TZ = "America/Indiana/Indianapolis"; // observes US DST

describe("time zone helpers", () => {
  it("maps local 10:00 to UTC on both sides of the March DST change", () => {
    // DST starts Sunday 2026-03-08 at 02:00 local.
    expect(zonedToUtc("2026-03-07", "10:00", TZ).toISOString()).toBe("2026-03-07T15:00:00.000Z");
    expect(zonedToUtc("2026-03-14", "10:00", TZ).toISOString()).toBe("2026-03-14T14:00:00.000Z");
  });

  it("maps across the November DST change", () => {
    // DST ends Sunday 2026-11-01 at 02:00 local.
    expect(zonedToUtc("2026-10-31", "09:00", TZ).toISOString()).toBe("2026-10-31T13:00:00.000Z");
    expect(zonedToUtc("2026-11-07", "09:00", TZ).toISOString()).toBe("2026-11-07T14:00:00.000Z");
  });

  it("round-trips local date and time", () => {
    const instant = zonedToUtc("2026-12-05", "17:45", TZ);
    expect(localDate(instant, TZ)).toBe("2026-12-05");
    expect(localTime(instant, TZ)).toBe("17:45");
    // Late evening local is already the next day in UTC.
    const late = zonedToUtc("2026-12-05", "21:30", TZ);
    expect(late.toISOString().slice(0, 10)).toBe("2026-12-06");
    expect(localDate(late, TZ)).toBe("2026-12-05");
  });

  it("resolves a time inside the spring-forward gap to a real instant", () => {
    const t = zonedToUtc("2026-03-08", "02:30", TZ);
    expect(localTime(t, TZ)).toBe("03:30");
  });

  it("knows weekdays and adds days across month ends", () => {
    expect(weekdayOf("2026-12-05")).toBe("sat");
    expect(weekdayOf("2026-12-07")).toBe("mon");
    expect(addDays("2026-12-31", 1)).toBe("2027-01-01");
    expect(addDays("2026-03-01", -1)).toBe("2026-02-28");
  });

  it("validates zones and speaks times", () => {
    expect(isValidTimeZone(TZ)).toBe(true);
    expect(isValidTimeZone("Mars/Olympus")).toBe(false);
    expect(spokenTime("09:00")).toBe("9 AM");
    expect(spokenTime("13:30")).toBe("1:30 PM");
    expect(spokenTime("00:15")).toBe("12:15 AM");
  });
});

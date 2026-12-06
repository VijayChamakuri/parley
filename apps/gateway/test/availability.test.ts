import { type BusinessConfig, DEMO_BUSINESS_CONFIG, zonedToUtc } from "@parley/shared";
import { describe, expect, it } from "vitest";
import { freeSlots, withinHours } from "../src/tools/availability";

const TZ = "America/Indiana/Indianapolis";
const LONG_AGO = new Date("2020-01-01T00:00:00Z");
const short: BusinessConfig = {
  slotMinutes: 30,
  weeklyHours: { ...DEMO_BUSINESS_CONFIG.weeklyHours, sat: [{ open: "09:00", close: "11:00" }] },
  services: DEMO_BUSINESS_CONFIG.services,
};

describe("freeSlots", () => {
  it("steps by slot length and keeps the service inside hours", () => {
    const slots = (duration: number) =>
      freeSlots({
        config: short,
        timeZone: TZ,
        date: "2026-12-12",
        durationMinutes: duration,
        busy: [],
        now: LONG_AGO,
      });
    expect(slots(30)).toEqual(["09:00", "09:30", "10:00", "10:30"]);
    expect(slots(45)).toEqual(["09:00", "09:30", "10:00"]);
    expect(slots(120)).toEqual(["09:00"]);
    expect(slots(150)).toEqual([]);
  });

  it("returns nothing on a closed day", () => {
    // 2026-12-13 is a Sunday; Demo Barbershop is closed Sunday and Monday.
    expect(
      freeSlots({
        config: short,
        timeZone: TZ,
        date: "2026-12-13",
        durationMinutes: 30,
        busy: [],
        now: LONG_AGO,
      }),
    ).toEqual([]);
  });

  it("skips slots that overlap existing bookings", () => {
    const busy = [
      {
        startAt: zonedToUtc("2026-12-12", "09:30", TZ),
        endAt: zonedToUtc("2026-12-12", "10:00", TZ),
      },
    ];
    expect(
      freeSlots({
        config: short,
        timeZone: TZ,
        date: "2026-12-12",
        durationMinutes: 45,
        busy,
        now: LONG_AGO,
      }),
    ).toEqual(["10:00"]);
  });

  it("skips slots that already started", () => {
    const now = zonedToUtc("2026-12-12", "09:45", TZ);
    expect(
      freeSlots({
        config: short,
        timeZone: TZ,
        date: "2026-12-12",
        durationMinutes: 30,
        busy: [],
        now,
      }),
    ).toEqual(["10:00", "10:30"]);
  });

  it("uses the tenant's local time across a DST change", () => {
    // 2026-03-07 (before DST) and 2026-03-14 (after) are both Saturdays.
    // A booking at 15:00Z is 10:00 local before the change and 11:00 after.
    for (const [date, freeAt10] of [
      ["2026-03-07", false],
      ["2026-03-14", true],
    ] as const) {
      const busy = [
        { startAt: new Date(`${date}T15:00:00Z`), endAt: new Date(`${date}T15:30:00Z`) },
      ];
      const slots = freeSlots({
        config: short,
        timeZone: TZ,
        date,
        durationMinutes: 30,
        busy,
        now: LONG_AGO,
      });
      expect(slots.includes("10:00"), date).toBe(freeAt10);
    }
  });
});

describe("withinHours", () => {
  it("checks start and end against the day's intervals", () => {
    expect(withinHours(DEMO_BUSINESS_CONFIG, "2026-12-12", "17:30", 30)).toBe(true);
    expect(withinHours(DEMO_BUSINESS_CONFIG, "2026-12-12", "17:45", 30)).toBe(false);
    expect(withinHours(DEMO_BUSINESS_CONFIG, "2026-12-12", "08:45", 30)).toBe(false);
    expect(withinHours(DEMO_BUSINESS_CONFIG, "2026-12-14", "10:00", 30)).toBe(false); // Monday
  });
});

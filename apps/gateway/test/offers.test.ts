import { EMPTY_LATENCY_DETAILS } from "@parley/shared";
import { describe, expect, it } from "vitest";
import { callOffersAlternative, offersAlternative } from "../src/bench/observed";
import { offeredStarts, spokenStarts } from "../src/tools/offers";
import {
  availabilityAnswer,
  closedDayAnswer,
  confirmationAnswer,
} from "../src/tools/templated-answers";

// ADR 0009: the structured "offered an alternative" signal, and every
// template phrasing checked against the text scorer.

const result = (body: Record<string, unknown>) =>
  JSON.stringify({
    ok: true,
    date: "2026-12-12",
    day: "Saturday, December 12",
    service: "haircut",
    duration_minutes: 30,
    open: true,
    requested_start: "10:00",
    requested_start_available: false,
    alternate_starts: ["09:30", "10:30"],
    free_starts: ["09:00", "09:30", "10:30"],
    more_free_starts: 0,
    ...body,
  });

describe("spokenStarts", () => {
  it("reads digit, word and noon times in 12-hour speech", () => {
    expect(spokenStarts("I can offer 9:30 AM or 10:30 a.m. instead.")).toEqual(["09:30", "10:30"]);
    expect(spokenStarts("Ten AM this Tuesday, or 1:15 PM, or noon.")).toEqual([
      "10:00",
      "13:15",
      "12:00",
    ]);
    expect(spokenStarts("12 AM and 12 PM")).toEqual(["00:00", "12:00"]);
    expect(spokenStarts("We're open Tuesday through Saturday.")).toEqual([]);
    expect(spokenStarts("Would 9:30 work?")).toEqual(["09:30", "21:30"]);
  });
});

describe("offeredStarts", () => {
  it("records spoken alternatives from the turn's results, not the requested time", () => {
    const text = "Sorry, 10 AM isn't available. I can offer 9:30 AM or 10:30 AM instead.";
    expect(offeredStarts(text, [result({})])).toEqual(["09:30", "10:30"]);
  });

  it("matches a bare time against the tool's starts", () => {
    expect(offeredStarts("Would 10:30 work instead?", [result({})])).toEqual(["10:30"]);
  });

  it("records nothing for a free requested time or a time no tool returned", () => {
    const free = result({ requested_start_available: true, alternate_starts: [] });
    expect(offeredStarts("Good news, 10 AM is open.", [free])).toEqual([]);
    expect(offeredStarts("How about 4 PM?", [result({})])).toEqual([]);
    expect(offeredStarts("I can offer 9:30 AM.", [])).toEqual([]);
  });

  it("counts any start on the next open date, even at the requested time", () => {
    const closed = result({
      date: "2026-12-13",
      open: false,
      alternate_starts: [],
      free_starts: [],
      next_open_date: "2026-12-15",
      next_open_starts: ["09:45", "10:00"],
    });
    expect(offeredStarts("Would 10 AM on Tuesday work?", [closed])).toEqual(["10:00"]);
  });

  it("ignores results that are not availability results", () => {
    expect(offeredStarts("9:30 AM", ["not json", '{"ok":false}'])).toEqual([]);
  });
});

describe("every template phrasing under the scorer", () => {
  it("counts the alternative and closed-day templates as offers, structured and by wording", () => {
    const taken = result({});
    const alternative = availabilityAnswer(taken) ?? "";
    expect(offersAlternative(alternative)).toBe(true);
    expect(offeredStarts(alternative, [taken])).toEqual(["09:30", "10:30"]);

    const short = availabilityAnswer(taken, undefined, "Let me check 10 AM on Saturday.") ?? "";
    expect(short).toMatch(/^Sorry, that time isn't available/);
    expect(offersAlternative(short)).toBe(true);
    expect(offeredStarts(short, [taken])).toEqual(["09:30", "10:30"]);

    const single = result({ alternate_starts: ["17:30"], free_starts: ["17:30"] });
    const one = availabilityAnswer(single) ?? "";
    expect(offersAlternative(one)).toBe(true);
    expect(offeredStarts(one, [single])).toEqual(["17:30"]);

    const closed = result({
      date: "2026-12-13",
      open: false,
      alternate_starts: [],
      free_starts: [],
      next_open_date: "2026-12-15",
      next_open_starts: ["10:00"],
    });
    const closedText = closedDayAnswer(closed) ?? "";
    expect(closedText).toBe(
      "We're closed on Sundays. Would 10 AM on Tuesday, December 15 work for you?",
    );
    expect(offersAlternative(closedText)).toBe(true);
    expect(offeredStarts(closedText, [closed])).toEqual(["10:00"]);
  });

  it("does not count the available or confirmation templates as offers", () => {
    const free = result({ requested_start_available: true, alternate_starts: [] });
    for (const known of [
      { name: false, phone: false },
      { name: true, phone: false },
      { name: false, phone: true },
    ]) {
      for (const said of ["", "Let me check 10 AM."]) {
        const text = availabilityAnswer(free, known, said) ?? "";
        expect(text).toMatch(/^Good news/);
        expect(offersAlternative(text)).toBe(false);
        expect(offeredStarts(`${said} ${text}`, [free])).toEqual([]);
      }
    }
    const confirmation = confirmationAnswer({
      ok: true,
      booking_id: "b1",
      service: "haircut",
      day: "Saturday, December 12",
      time: "10 AM",
      customer_name: "Sam Reed",
    });
    expect(offersAlternative(confirmation)).toBe(false);
    expect(offeredStarts(confirmation, [free])).toEqual([]);
  });
});

describe("callOffersAlternative", () => {
  const offer = "That slot is unavailable. I can offer 10:30 AM instead. Would that work for you?";
  it("decides from offered_starts when turns carry it", () => {
    expect(
      callOffersAlternative([
        { text: "Good news.", latency_details: { ...EMPTY_LATENCY_DETAILS, offered_starts: [] } },
        { text: offer, latency_details: { ...EMPTY_LATENCY_DETAILS, offered_starts: ["10:30"] } },
      ]),
    ).toBe(true);
    // Wording alone does not count once the structured signal exists.
    expect(
      callOffersAlternative([
        { text: offer, latency_details: { ...EMPTY_LATENCY_DETAILS, offered_starts: [] } },
      ]),
    ).toBe(false);
  });

  it("falls back to the wording for calls recorded before ADR 0009", () => {
    expect(callOffersAlternative([{ text: offer, latency_details: EMPTY_LATENCY_DETAILS }])).toBe(
      true,
    );
    expect(callOffersAlternative([{ text: offer, latency_details: null }])).toBe(true);
    expect(callOffersAlternative([{ text: "Have a great day!" }])).toBe(false);
  });
});

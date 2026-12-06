import { DEMO_BUSINESS_CONFIG, zonedToUtc } from "@parley/shared";
import { describe, expect, it } from "vitest";
import { FakeSms } from "../src/providers/sms/fake";
import { MemoryBookingStore } from "../src/tools/booking-store";
import {
  availabilityAnswer,
  type BookingConfirmation,
  closedDayAnswer,
  confirmationAnswer,
  mentionsName,
  mentionsPhoneNumber,
  noteBookings,
  type RoundCall,
  templatedAnswer,
} from "../src/tools/templated-answers";
import { runTool, type ToolContext } from "../src/tools/toolbox";

const availability = (body: Record<string, unknown>) =>
  JSON.stringify({
    ok: true,
    date: "2026-12-12",
    day: "Saturday, December 12",
    service: "haircut",
    duration_minutes: 30,
    open: true,
    requested_start: "10:00",
    requested_start_available: true,
    alternate_starts: [],
    free_starts: ["10:00"],
    more_free_starts: 0,
    ...body,
  });

const BOOKING: BookingConfirmation = {
  ok: true,
  booking_id: "b1",
  service: "haircut",
  day: "Saturday, December 12",
  time: "10 AM",
  customer_name: "Sam Reed",
};

const call = (name: string, content: unknown, input: unknown = {}, isError = false): RoundCall => ({
  name,
  input,
  content: typeof content === "string" ? content : JSON.stringify(content),
  isError,
});

const NONE = {
  bookings: new Map<string, BookingConfirmation>(),
  caller: { name: false, phone: false },
};

describe("availabilityAnswer", () => {
  it("confirms a free requested time and asks for name and number", () => {
    expect(availabilityAnswer(availability({}))).toBe(
      "Good news, 10 AM on Saturday, December 12 is open for a haircut. Can I get your name and a mobile number for the text confirmation?",
    );
  });

  it("offers the two nearest alternatives in time order", () => {
    const text = availabilityAnswer(
      availability({
        requested_start_available: false,
        alternate_starts: ["10:15", "09:45", "10:30"],
      }),
    );
    expect(text).toBe(
      "Sorry, 10 AM on Saturday, December 12 isn't available for a haircut. I can offer 9:45 AM or 10:15 AM instead. Would either work for you?",
    );
  });

  it("offers a single alternative with a singular question", () => {
    const text = availabilityAnswer(
      availability({ requested_start_available: false, alternate_starts: ["17:30"] }),
    );
    expect(text).toBe(
      "Sorry, 10 AM on Saturday, December 12 isn't available for a haircut. I can offer 5:30 PM instead. Would that work for you?",
    );
  });

  it("uses 12-hour times: noon, midnight hour, minutes and PM", () => {
    const at = (start: string) =>
      availabilityAnswer(availability({ requested_start: start }))?.split(" on ")[0];
    expect(at("12:00")).toBe("Good news, 12 PM");
    expect(at("00:15")).toBe("Good news, 12:15 AM");
    expect(at("13:05")).toBe("Good news, 1:05 PM");
    expect(at("09:30")).toBe("Good news, 9:30 AM");
  });

  it("says 'that time' when the turn already named the requested time (ADR 0009)", () => {
    const known = { name: false, phone: false };
    expect(availabilityAnswer(availability({}), known, "Let me check Saturday at 10 AM.")).toBe(
      "Good news, that time is open for a haircut. Can I get your name and a mobile number for the text confirmation?",
    );
    expect(
      availabilityAnswer(
        availability({ requested_start_available: false, alternate_starts: ["10:30"] }),
        known,
        "Let me check ten AM on Saturday.",
      ),
    ).toBe(
      "Sorry, that time isn't available for a haircut. I can offer 10:30 AM instead. Would that work for you?",
    );
    // A different time in the earlier text keeps the full form.
    expect(availabilityAnswer(availability({}), known, "Let me check 11 AM.")).toMatch(
      /^Good news, 10 AM on Saturday, December 12/,
    );
  });

  it("uses 'an' before a vowel", () => {
    expect(availabilityAnswer(availability({ service: "eyebrow trim" }))).toContain(
      "open for an eyebrow trim",
    );
  });

  it("returns null when the result is not unambiguous", () => {
    expect(
      availabilityAnswer(availability({ requested_start_available: false, alternate_starts: [] })),
    ).toBeNull();
    const {
      requested_start: _a,
      requested_start_available: _b,
      ...noTime
    } = JSON.parse(availability({}));
    expect(availabilityAnswer(JSON.stringify(noTime))).toBeNull();
    expect(availabilityAnswer(JSON.stringify({ ok: false, reason: "unknown_service" }))).toBeNull();
    expect(availabilityAnswer("not json")).toBeNull();
  });
});

describe("confirmationAnswer", () => {
  it("reads back the booking with the caller's first name and the text", () => {
    expect(confirmationAnswer(BOOKING)).toBe(
      "You're all set, Sam: a haircut on Saturday, December 12 at 10 AM. A confirmation text is on its way to your mobile. Is there anything else I can help with?",
    );
  });

  it("leaves the name out when it is blank", () => {
    expect(confirmationAnswer({ ...BOOKING, customer_name: " " })).toMatch(/^You're all set: a /);
  });
});

describe("templatedAnswer", () => {
  const bookings = new Map([["b1", BOOKING]]);
  const sms = call("send_sms_confirmation", { ok: true, status: "sent" }, { booking_id: "b1" });

  it("answers a lone, unambiguous availability check", () => {
    expect(templatedAnswer([call("check_availability", availability({}))], NONE)).toMatch(
      /^Good news/,
    );
  });

  it("asks only for what the caller has not given, and lets the model book when both are known (ADR 0009)", () => {
    const check = [call("check_availability", availability({}))];
    const ask = (name: boolean, phone: boolean) =>
      templatedAnswer(check, { ...NONE, caller: { name, phone } });
    expect(ask(true, false)).toBe(
      "Good news, 10 AM on Saturday, December 12 is open for a haircut. Can I get a mobile number for the text confirmation?",
    );
    expect(ask(false, true)).toBe(
      "Good news, 10 AM on Saturday, December 12 is open for a haircut. Can I get your name for the booking?",
    );
    expect(ask(true, true)).toBeNull();
    // A taken time still offers alternatives whatever the caller has given.
    const taken = [
      call(
        "check_availability",
        availability({ requested_start_available: false, alternate_starts: ["10:30"] }),
      ),
    ];
    expect(templatedAnswer(taken, { ...NONE, caller: { name: true, phone: true } })).toMatch(
      /^Sorry, 10 AM/,
    );
  });

  it("offers a concrete time on the next open date for a closed day (ADR 0009)", () => {
    const closed = (body: Record<string, unknown>) =>
      call(
        "check_availability",
        availability({
          date: "2026-12-13",
          open: false,
          requested_start_available: false,
          alternate_starts: [],
          free_starts: [],
          next_open_date: "2026-12-15",
          next_open_day: "Tuesday, December 15",
          next_open_starts: ["09:00", "09:15", "09:45", "10:30", "11:00"],
          ...body,
        }),
      );
    // The next open start closest to the requested 10 AM (earlier on a tie).
    expect(templatedAnswer([closed({})], NONE)).toBe(
      "We're closed on Sundays. Would 9:45 AM on Tuesday, December 15 work for you?",
    );
    expect(templatedAnswer([closed({ requested_start: "10:30" })], NONE)).toBe(
      "We're closed on Sundays. Would 10:30 AM on Tuesday, December 15 work for you?",
    );
    const {
      requested_start: _a,
      requested_start_available: _b,
      ...noTime
    } = JSON.parse(closed({}).content);
    expect(closedDayAnswer(JSON.stringify(noTime))).toBe(
      "We're closed on Sundays. Would 9 AM on Tuesday, December 15 work for you?",
    );
    // No next open date (nothing free in the window): the model answers.
    const { next_open_date: _c, next_open_starts: _d, ...none } = JSON.parse(closed({}).content);
    expect(templatedAnswer([call("check_availability", none)], NONE)).toBeNull();
  });

  it("leaves tool errors, ambiguous results and several calls to the model", () => {
    const error = call("check_availability", { error: "invalid_input" }, {}, true);
    expect(templatedAnswer([error], NONE)).toBeNull();
    const noAlternatives = availability({
      requested_start_available: false,
      alternate_starts: [],
    });
    expect(templatedAnswer([call("check_availability", noAlternatives)], NONE)).toBeNull();
    const two = [
      call("check_availability", availability({})),
      call("check_availability", availability({ date: "2026-12-15" })),
    ];
    expect(templatedAnswer(two, NONE)).toBeNull();
    expect(templatedAnswer([], NONE)).toBeNull();
  });

  it("confirms after a successful text for a booking this call made", () => {
    expect(templatedAnswer([sms], { ...NONE, bookings })).toBe(confirmationAnswer(BOOKING));
    expect(
      templatedAnswer(
        [call("send_sms_confirmation", { ok: true, already_sent: true }, { booking_id: "b1" })],
        { ...NONE, bookings },
      ),
    ).toBe(confirmationAnswer(BOOKING));
  });

  it("leaves booking to the model on any failure or a missing booking", () => {
    // Booking alone: the model still has to send the text.
    expect(templatedAnswer([call("book_appointment", BOOKING)], { ...NONE, bookings })).toBeNull();
    const failedSms = call(
      "send_sms_confirmation",
      { ok: false, status: "failed" },
      { booking_id: "b1" },
    );
    expect(templatedAnswer([failedSms], { ...NONE, bookings })).toBeNull();
    expect(templatedAnswer([sms], NONE)).toBeNull();
    const failedBooking = call("book_appointment", { ok: false, reason: "slot_taken" });
    expect(templatedAnswer([failedBooking, sms], { ...NONE, bookings })).toBeNull();
    const mixed = [call("check_availability", availability({})), sms];
    expect(templatedAnswer(mixed, { ...NONE, bookings })).toBeNull();
  });
});

describe("noteBookings and mentionsPhoneNumber", () => {
  it("remembers successful bookings only", () => {
    const seen = new Map<string, BookingConfirmation>();
    noteBookings(seen, [
      call("book_appointment", { ok: false, reason: "slot_taken" }),
      call("book_appointment", BOOKING),
      call("check_availability", availability({})),
    ]);
    expect([...seen.keys()]).toEqual(["b1"]);
  });

  it("spots a stated name but not other uses of 'I'm'", () => {
    expect(mentionsName("My name is Sam Reed, and my number is 317")).toBe(true);
    expect(mentionsName("the name's Sam")).toBe(true);
    expect(mentionsName("I'm just checking.")).toBe(false);
    expect(mentionsName("a haircut this coming Friday")).toBe(false);
  });

  it("spots phone numbers but not times or dates", () => {
    expect(mentionsPhoneNumber("my number is (317) 555-0115")).toBe(true);
    expect(mentionsPhoneNumber("317. 55550119")).toBe(true);
    expect(mentionsPhoneNumber("Saturday at 10:30 on 12/12")).toBe(false);
    expect(mentionsPhoneNumber("a haircut at ten")).toBe(false);
  });
});

describe("templated answers in the tenant's time zone", () => {
  // Kolkata is UTC+5:30: 9:30 AM local on Saturday is 4 AM UTC.
  const TZ = "Asia/Kolkata";
  const ctx = (): ToolContext => {
    const tenant = {
      id: "t1",
      name: "Shop",
      timeZone: TZ,
      config: DEMO_BUSINESS_CONFIG,
      disclosureText: "This call may be recorded.",
    };
    return {
      tenant,
      callId: "call-1",
      bookings: new MemoryBookingStore([tenant]),
      sms: new FakeSms(),
      now: () => zonedToUtc("2026-12-11", "12:00", TZ),
    };
  };

  it("speaks the local wall-clock day and time of availability and of a booking", async () => {
    const c = ctx();
    const checked = await runTool(c, "check_availability", {
      service: "haircut",
      date: "2026-12-12",
      requested_start: "09:30",
    });
    expect(availabilityAnswer(checked.content)).toBe(
      "Good news, 9:30 AM on Saturday, December 12 is open for a haircut. Can I get your name and a mobile number for the text confirmation?",
    );

    const booked = await runTool(c, "book_appointment", {
      service: "haircut",
      start: "2026-12-12T09:30",
      customer_name: "Sam Reed",
      customer_phone: "317 555 0100",
    });
    const id = (JSON.parse(booked.content) as { booking_id: string }).booking_id;
    const sent = await runTool(c, "send_sms_confirmation", { booking_id: id });
    const seen = new Map<string, BookingConfirmation>();
    const round = [call("book_appointment", booked.content)];
    noteBookings(seen, round);
    expect(
      templatedAnswer([call("send_sms_confirmation", sent.content, { booking_id: id })], {
        bookings: seen,
        caller: { name: true, phone: true },
      }),
    ).toBe(
      "You're all set, Sam: a haircut on Saturday, December 12 at 9:30 AM. A confirmation text is on its way to your mobile. Is there anything else I can help with?",
    );
  });
});

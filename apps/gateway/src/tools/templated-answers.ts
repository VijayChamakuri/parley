import { minutesOf, spokenDate, spokenTime, WEEKDAY_NAMES, weekdayOf } from "@parley/shared";
import { z } from "zod";
import { spokenStarts } from "./offers";

// Deterministic replies for the most common tool results (ADR 0008). When a
// round's result answers the caller outright, the gateway speaks one of these
// instead of asking the model for a second round. Anything else returns null
// and the model answers as before. All phrasing lives in this module.

/** One tool call of a finished round, with the JSON result it produced. */
export interface RoundCall {
  name: string;
  input: unknown;
  content: string;
  isError: boolean;
}

const availabilitySchema = z.object({
  ok: z.literal(true),
  date: z.string(),
  service: z.string(),
  requested_start: z.string(),
  requested_start_available: z.boolean(),
  alternate_starts: z.array(z.string()),
});

const closedSchema = z.object({
  ok: z.literal(true),
  date: z.string(),
  open: z.literal(false),
  requested_start: z.string().optional(),
  next_open_date: z.string(),
  next_open_starts: z.array(z.string()).min(1),
});

const bookingSchema = z.object({
  ok: z.literal(true),
  booking_id: z.string(),
  service: z.string(),
  day: z.string(),
  time: z.string(),
  customer_name: z.string(),
});

export type BookingConfirmation = z.infer<typeof bookingSchema>;

const smsSchema = z.object({ ok: z.literal(true) });
const smsInputSchema = z.object({ booking_id: z.string() });

function parse<T>(schema: z.ZodType<T>, content: string): T | null {
  try {
    const parsed = schema.safeParse(JSON.parse(content));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

const article = (word: string) => (/^[aeiou]/i.test(word) ? "an" : "a");

/** What the caller has already given in this call (ADR 0009: ask only for what is missing). */
export interface CallerDetails {
  name: boolean;
  phone: boolean;
}

function askForDetails(known: CallerDetails): string | null {
  if (!known.name && !known.phone) {
    return "Can I get your name and a mobile number for the text confirmation?";
  }
  if (!known.name) return "Can I get your name for the booking?";
  if (!known.phone) return "Can I get a mobile number for the text confirmation?";
  return null;
}

/**
 * The reply to an unambiguous check_availability result: the requested time
 * is free, or it is not and there is at least one alternative. The result's
 * date and times are the tenant's local wall-clock values. A free time with
 * the caller's name and number both known returns null: the model books.
 */
export function availabilityAnswer(
  content: string,
  known: CallerDetails = { name: false, phone: false },
  alreadySaid = "",
): string | null {
  const r = parse(availabilitySchema, content);
  if (!r) return null;
  const service = `${article(r.service)} ${r.service}`;
  // ADR 0009: if this turn already named the requested time ("Let me check
  // Tuesday at 10 AM"), say "that time" instead of repeating day and time.
  const slot = spokenStarts(alreadySaid).includes(r.requested_start)
    ? "that time"
    : `${spokenTime(r.requested_start)} on ${spokenDate(r.date)}`;
  if (r.requested_start_available) {
    const ask = askForDetails(known);
    return ask ? `Good news, ${slot} is open for ${service}. ${ask}` : null;
  }
  const options = r.alternate_starts
    .slice(0, 2)
    .toSorted((a, b) => minutesOf(a) - minutesOf(b))
    .map(spokenTime);
  if (options.length === 0) return null;
  return `Sorry, ${slot} isn't available for ${service}. I can offer ${options.join(" or ")} instead. Would ${options.length === 1 ? "that" : "either"} work for you?`;
}

/**
 * A closed day (ADR 0009): say so and offer one concrete time on the next
 * open date, inside the question. The time is the next open start closest to
 * the requested one, or the first if no time was requested.
 */
export function closedDayAnswer(content: string): string | null {
  const r = parse(closedSchema, content);
  if (!r) return null;
  const target = r.requested_start;
  const [start] =
    target === undefined
      ? r.next_open_starts
      : r.next_open_starts.toSorted(
          (a, b) =>
            Math.abs(minutesOf(a) - minutesOf(target)) - Math.abs(minutesOf(b) - minutesOf(target)),
        );
  if (!start) return null;
  return `We're closed on ${WEEKDAY_NAMES[weekdayOf(r.date)]}s. Would ${spokenTime(start)} on ${spokenDate(r.next_open_date)} work for you?`;
}

/** The read-back after a booking and its confirmation text both succeeded. */
export function confirmationAnswer(booking: BookingConfirmation): string {
  const first = booking.customer_name.trim().split(/\s+/)[0];
  const who = first ? `, ${first}` : "";
  return `You're all set${who}: ${article(booking.service)} ${booking.service} on ${booking.day} at ${booking.time}. A confirmation text is on its way to your mobile. Is there anything else I can help with?`;
}

/** Remember each successful booking of a round, by id, for a later confirmation. */
export function noteBookings(bookings: Map<string, BookingConfirmation>, calls: RoundCall[]) {
  for (const call of calls) {
    if (call.name !== "book_appointment" || call.isError) continue;
    const booking = parse(bookingSchema, call.content);
    if (booking) bookings.set(booking.booking_id, booking);
  }
}

/** True if the caller said their name ("my name is Sam"). */
export function mentionsName(text: string): boolean {
  return /\b(?:my name is|my name's|the name is|name's)\s+[a-z]/i.test(text);
}

/** True if the text holds something shaped like a phone number (seven or more digits). */
export function mentionsPhoneNumber(text: string): boolean {
  return /\d(?:[\s().-]*\d){6,}/.test(text);
}

/**
 * The templated reply for a finished round, or null to let the model answer.
 *   - A lone check_availability with an unambiguous result; once the caller
 *     has given both name and number, a free time is left to the model,
 *     which books it.
 *   - A lone check_availability for a closed day with a next open date.
 *   - Booking and texting calls only, all successful, including a text for a
 *     booking this call made.
 */
export function templatedAnswer(
  calls: RoundCall[],
  context: {
    bookings: ReadonlyMap<string, BookingConfirmation>;
    caller: CallerDetails;
    /** What the agent already said this turn. */
    alreadySaid?: string;
  },
): string | null {
  const [only] = calls;
  if (calls.length === 1 && only?.name === "check_availability") {
    if (only.isError) return null;
    return (
      availabilityAnswer(only.content, context.caller, context.alreadySaid) ??
      closedDayAnswer(only.content)
    );
  }
  const bookingRound = calls.every(
    (c) => c.name === "book_appointment" || c.name === "send_sms_confirmation",
  );
  const sms = calls.find((c) => c.name === "send_sms_confirmation");
  if (!bookingRound || !sms) return null;
  for (const call of calls) {
    if (call.isError || !parse(smsSchema, call.content)) return null;
  }
  const id = smsInputSchema.safeParse(sms.input).data?.booking_id;
  const booking = id === undefined ? undefined : context.bookings.get(id);
  return booking ? confirmationAnswer(booking) : null;
}

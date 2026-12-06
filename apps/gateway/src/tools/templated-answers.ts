import { minutesOf, spokenDate, spokenTime } from "@parley/shared";
import { z } from "zod";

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

/**
 * The reply to an unambiguous check_availability result: the requested time
 * is free, or it is not and there is at least one alternative. The result's
 * date and times are the tenant's local wall-clock values.
 */
export function availabilityAnswer(content: string): string | null {
  const r = parse(availabilitySchema, content);
  if (!r) return null;
  const day = spokenDate(r.date);
  const service = `${article(r.service)} ${r.service}`;
  const asked = spokenTime(r.requested_start);
  if (r.requested_start_available) {
    return `Good news, ${asked} on ${day} is open for ${service}. Can I get your name and a mobile number for the text confirmation?`;
  }
  const options = r.alternate_starts
    .slice(0, 2)
    .toSorted((a, b) => minutesOf(a) - minutesOf(b))
    .map(spokenTime);
  if (options.length === 0) return null;
  return `Sorry, ${asked} on ${day} isn't available for ${service}. I can offer ${options.join(" or ")} instead. Would ${options.length === 1 ? "that" : "either"} work for you?`;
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

/** True if the text holds something shaped like a phone number (seven or more digits). */
export function mentionsPhoneNumber(text: string): boolean {
  return /\d(?:[\s().-]*\d){6,}/.test(text);
}

/**
 * The templated reply for a finished round, or null to let the model answer.
 *   - A lone check_availability with an unambiguous result, before the
 *     caller has given a phone number (after that the model may book next).
 *   - Booking and texting calls only, all successful, including a text for a
 *     booking this call made.
 */
export function templatedAnswer(
  calls: RoundCall[],
  context: { bookings: ReadonlyMap<string, BookingConfirmation>; callerGavePhone: boolean },
): string | null {
  const [only] = calls;
  if (calls.length === 1 && only?.name === "check_availability") {
    if (only.isError || context.callerGavePhone) return null;
    return availabilityAnswer(only.content);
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

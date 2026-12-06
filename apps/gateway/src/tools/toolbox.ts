import {
  addDays,
  type BusinessConfig,
  bookAppointmentInputSchema,
  type ControlToolName,
  checkAvailabilityInputSchema,
  findService,
  leaveVoicemailInputSchema,
  localDate,
  localTime,
  minutesOf,
  normalizePhone,
  sendSmsConfirmationInputSchema,
  spokenDate,
  spokenTime,
  type ToolName,
  transferToHumanInputSchema,
  WEEKDAY_NAMES,
  weekdayOf,
  zonedToUtc,
} from "@parley/shared";
import { z } from "zod";
import type { SmsProvider } from "../providers/sms/types";
import type { LlmToolDefinition } from "../providers/types";
import { freeSlots, localDayBounds, withinHours } from "./availability";
import type { BookingStore, TenantProfile } from "./booking-store";

// The agent's tools. Every call is scoped to the session's tenant. Business
// failures (slot taken, bad phone) come back as ok:false results the LLM can
// explain; unexpected errors come back as error results. Nothing is thrown
// into the call.

export interface ToolContext {
  tenant: TenantProfile & { config: BusinessConfig };
  /** The current call; part of each booking's idempotency key. */
  callId: string | null;
  bookings: BookingStore;
  sms: SmsProvider;
  now: () => Date;
}

export interface ToolResult {
  /** JSON sent back to the LLM as the tool result. */
  content: string;
  /** True for unexpected failures (bad input, internal error). */
  isError: boolean;
  /** False for business failures too; used for the live view and logs. */
  ok: boolean;
}

/** At most this many free slots go back to the LLM; it says how many more exist. */
const MAX_SLOTS = 12;

/** How far ahead a closed day's result looks for the next open date. */
const NEXT_OPEN_DAYS = 14;

const TOOLS = {
  check_availability: {
    schema: checkAvailabilityInputSchema,
    description:
      "List free starts for a service on one local date. Include requested_start for an exact time and use requested_start_available to tell the caller whether it is free.",
  },
  book_appointment: {
    schema: bookAppointmentInputSchema,
    description:
      "Book a service at a local start time for the caller. Needs the caller's name and mobile number. Safe to retry: the same request returns the same booking.",
  },
  send_sms_confirmation: {
    schema: sendSmsConfirmationInputSchema,
    description:
      "Text the booking confirmation to the caller's mobile number. Call once after booking.",
  },
} satisfies Record<ToolName, { schema: z.ZodType; description: string }>;

/** Call-control tools (M6): the call session acts on these itself, on phone calls only. */
const CONTROL_TOOLS = {
  transfer_to_human: {
    schema: transferToHumanInputSchema,
    description:
      "Hand the call to a person at the business. Use when the caller asks for a person. If nobody is available the caller can leave a message.",
  },
  leave_voicemail: {
    schema: leaveVoicemailInputSchema,
    description: "Let the caller leave a voicemail message. Use when they ask to leave a message.",
  },
} satisfies Record<ControlToolName, { schema: z.ZodType; description: string }>;

function definition(name: string, schema: z.ZodType, description: string): LlmToolDefinition {
  const { $schema: _ignored, ...inputSchema } = z.toJSONSchema(schema) as Record<string, unknown>;
  return { name, description, inputSchema };
}

export function toolDefinitions(options: { control?: boolean } = {}): LlmToolDefinition[] {
  const data = (Object.keys(TOOLS) as ToolName[]).map((name) =>
    definition(name, TOOLS[name].schema, TOOLS[name].description),
  );
  if (!options.control) return data;
  return [
    ...data,
    ...(Object.keys(CONTROL_TOOLS) as ControlToolName[]).map((name) =>
      definition(name, CONTROL_TOOLS[name].schema, CONTROL_TOOLS[name].description),
    ),
  ];
}

const result = (ok: boolean, body: Record<string, unknown>): ToolResult => ({
  content: JSON.stringify({ ok, ...body }),
  isError: false,
  ok,
});

const errorResult = (error: string, details?: unknown): ToolResult => ({
  content: JSON.stringify({ error, ...(details === undefined ? {} : { details }) }),
  isError: true,
  ok: false,
});

/** Run one tool call. Never throws. */
export async function runTool(ctx: ToolContext, name: string, input: unknown): Promise<ToolResult> {
  if (!(name in TOOLS)) return errorResult("unknown_tool");
  const parsed = TOOLS[name as ToolName].schema.safeParse(input);
  if (!parsed.success) return errorResult("invalid_input", z.prettifyError(parsed.error));
  try {
    switch (name as ToolName) {
      case "check_availability":
        return await checkAvailability(
          ctx,
          parsed.data as z.infer<typeof checkAvailabilityInputSchema>,
        );
      case "book_appointment":
        return await bookAppointment(
          ctx,
          parsed.data as z.infer<typeof bookAppointmentInputSchema>,
        );
      case "send_sms_confirmation":
        return await sendSmsConfirmation(
          ctx,
          parsed.data as z.infer<typeof sendSmsConfirmationInputSchema>,
        );
    }
  } catch {
    return errorResult("internal_error");
  }
  return errorResult("unknown_tool");
}

function serviceNames(config: BusinessConfig): string[] {
  return config.services.map((s) => s.name);
}

async function checkAvailability(
  ctx: ToolContext,
  input: z.infer<typeof checkAvailabilityInputSchema>,
): Promise<ToolResult> {
  const { config, timeZone } = ctx.tenant;
  const service = findService(config, input.service);
  if (!service) {
    return result(false, { reason: "unknown_service", services: serviceNames(config) });
  }
  const slotsOn = async (date: string) => {
    const { from, to } = localDayBounds(date, timeZone);
    const busy = await ctx.bookings.confirmedBetween(ctx.tenant.id, from, to);
    return freeSlots({
      config,
      timeZone,
      date,
      durationMinutes: service.durationMinutes,
      busy,
      now: ctx.now(),
    });
  };
  const slots = await slotsOn(input.date);
  const open = config.weeklyHours[weekdayOf(input.date)].length > 0;
  const requestedStart = input.requested_start;
  const requestedAvailable = requestedStart !== undefined && slots.includes(requestedStart);
  const closest =
    requestedStart !== undefined && !requestedAvailable
      ? nearest(slots, requestedStart).slice(0, 3)
      : [];

  // A closed day (ADR 0009): name the next open date with free starts, so the
  // agent can offer a concrete time instead of "another day".
  let nextOpen: Record<string, unknown> = {};
  if (!open) {
    for (
      let i = 1, date = addDays(input.date, 1);
      i <= NEXT_OPEN_DAYS;
      i++, date = addDays(date, 1)
    ) {
      if (config.weeklyHours[weekdayOf(date)].length === 0) continue;
      const free = await slotsOn(date);
      if (!free.length) continue;
      const starts =
        requestedStart === undefined
          ? free.slice(0, MAX_SLOTS)
          : nearest(free, requestedStart)
              .slice(0, MAX_SLOTS)
              .toSorted((a, b) => minutesOf(a) - minutesOf(b));
      nextOpen = {
        next_open_date: date,
        next_open_day: spokenDate(date),
        next_open_starts: starts,
      };
      break;
    }
  }

  return result(true, {
    date: input.date,
    day: spokenDate(input.date),
    service: service.name,
    duration_minutes: service.durationMinutes,
    open,
    ...(requestedStart !== undefined
      ? {
          requested_start: requestedStart,
          requested_start_available: requestedAvailable,
          alternate_starts: closest,
        }
      : {}),
    free_starts: slots.slice(0, MAX_SLOTS),
    more_free_starts: Math.max(0, slots.length - MAX_SLOTS),
    ...nextOpen,
  });
}

/** Starts ordered by distance from `target` (earlier first on a tie). */
function nearest(starts: string[], target: string): string[] {
  return starts.toSorted(
    (a, b) =>
      Math.abs(minutesOf(a) - minutesOf(target)) - Math.abs(minutesOf(b) - minutesOf(target)),
  );
}

async function bookAppointment(
  ctx: ToolContext,
  input: z.infer<typeof bookAppointmentInputSchema>,
): Promise<ToolResult> {
  const { config, timeZone } = ctx.tenant;
  const service = findService(config, input.service);
  if (!service) {
    return result(false, { reason: "unknown_service", services: serviceNames(config) });
  }
  const phone = normalizePhone(input.customer_phone);
  if (!phone) return result(false, { reason: "invalid_phone" });

  const [date = "", time = ""] = input.start.split("T");
  if (!withinHours(config, date, time, service.durationMinutes)) {
    const hours = config.weeklyHours[weekdayOf(date)];
    return result(false, {
      reason: "outside_hours",
      day: WEEKDAY_NAMES[weekdayOf(date)],
      hours: hours.map((h) => `${spokenTime(h.open)} to ${spokenTime(h.close)}`),
    });
  }
  const startAt = zonedToUtc(date, time, timeZone);
  if (startAt <= ctx.now()) return result(false, { reason: "in_the_past" });
  const endAt = new Date(startAt.getTime() + service.durationMinutes * 60_000);

  const created = await ctx.bookings.createBooking({
    tenantId: ctx.tenant.id,
    callId: ctx.callId,
    customerName: input.customer_name,
    customerPhone: phone,
    service: service.name,
    startAt,
    endAt,
    // A retried request for the same call, service and start books nothing new.
    idempotencyKey: `${ctx.callId ?? "no-call"}:${service.name}:${startAt.toISOString()}`,
  });
  if (created.kind === "slot_taken") return result(false, { reason: "slot_taken" });

  const b = created.booking;
  return result(true, {
    booking_id: b.id,
    already_booked: created.kind === "existing",
    service: b.service,
    day: spokenDate(localDate(b.startAt, timeZone)),
    time: spokenTime(localTime(b.startAt, timeZone)),
    customer_name: b.customerName,
    customer_phone: b.customerPhone,
  });
}

async function sendSmsConfirmation(
  ctx: ToolContext,
  input: z.infer<typeof sendSmsConfirmationInputSchema>,
): Promise<ToolResult> {
  const { timeZone } = ctx.tenant;
  const booking = await ctx.bookings.getBooking(ctx.tenant.id, input.booking_id);
  if (!booking) return result(false, { reason: "booking_not_found" });
  if (await ctx.bookings.smsSent(ctx.tenant.id, booking.id)) {
    return result(true, { already_sent: true });
  }
  const when = `${spokenDate(localDate(booking.startAt, timeZone))} at ${spokenTime(localTime(booking.startAt, timeZone))}`;
  const body = `${ctx.tenant.name}: your ${booking.service} is booked for ${when}. Call us if you need to change it.`;
  const sent = await ctx.sms.send({ to: booking.customerPhone, body });
  await ctx.bookings.recordSms({
    tenantId: ctx.tenant.id,
    bookingId: booking.id,
    toPhone: booking.customerPhone,
    body,
    status: sent.status,
    provider: ctx.sms.name,
    providerMessageId: sent.providerMessageId,
    error: sent.error,
  });
  return result(sent.status === "sent", { status: sent.status });
}

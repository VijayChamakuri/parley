import { z } from "zod";

// Tool inputs, shared by the gateway's tools and the JSON Schema the LLM sees.

const localDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "must be YYYY-MM-DD")
  .refine((v) => !Number.isNaN(Date.parse(`${v}T00:00:00Z`)), "not a real date");

/** A real calendar date, YYYY-MM-DD (no 2026-02-30): the pinned benchmark date (PARLEY_CALENDAR_DATE). */
export const calendarDateSchema = localDate.refine((v) => {
  // Zod runs this even when the format check failed, so never throw here.
  const date = new Date(`${v}T00:00:00Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().startsWith(v);
}, "not a real date");

/**
 * The calendar date benchmark and simulator runs pin by default: a Wednesday,
 * so "tomorrow", "Saturday" and closed days resolve the same in every run.
 */
export const DEFAULT_BENCH_CALENDAR_DATE = "2026-12-09";
export const DEFAULT_BENCH_CALENDAR_TIME = "10:00";
export const calendarTimeSchema = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "must be HH:MM");

const localDateTime = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}T([01]\d|2[0-3]):[0-5]\d$/, "must be YYYY-MM-DDTHH:MM")
  .refine((v) => !Number.isNaN(Date.parse(`${v}:00Z`)), "not a real date and time");

export const checkAvailabilityInputSchema = z.object({
  service: z.string().min(1).max(60).describe("Service name, exactly as listed by the business."),
  date: localDate.describe("Local date at the business, YYYY-MM-DD."),
  requested_start: z
    .string()
    .regex(/^([01]\d|2[0-3]):[0-5]\d$/)
    .optional()
    .describe("Use when the caller requested a specific local start time, HH:MM (24 h)."),
});

export const bookAppointmentInputSchema = z.object({
  service: z.string().min(1).max(60).describe("Service name, exactly as listed by the business."),
  start: localDateTime.describe("Local start time at the business, YYYY-MM-DDTHH:MM (24 h)."),
  customer_name: z.string().trim().min(1).max(80).describe("The caller's name."),
  customer_phone: z
    .string()
    .min(3)
    .max(32)
    .describe("The caller's mobile number for the text confirmation, as they said it."),
});

export const sendSmsConfirmationInputSchema = z.object({
  booking_id: z.string().uuid().describe("The booking id returned by book_appointment."),
});

export const TOOL_NAMES = [
  "check_availability",
  "book_appointment",
  "send_sms_confirmation",
] as const;
export type ToolName = (typeof TOOL_NAMES)[number];

// Call-control tools (M6, ADR 0011): offered on phone calls only. The call
// session acts on them itself (hand-off or voicemail) instead of running them
// as data tools.

export const transferToHumanInputSchema = z.object({
  reason: z
    .string()
    .min(1)
    .max(160)
    .describe("One short line for the staff member: what the caller needs. No phone numbers."),
});

export const leaveVoicemailInputSchema = z.object({});

export const CONTROL_TOOL_NAMES = ["transfer_to_human", "leave_voicemail"] as const;
export type ControlToolName = (typeof CONTROL_TOOL_NAMES)[number];

export function isControlTool(name: string): name is ControlToolName {
  return (CONTROL_TOOL_NAMES as readonly string[]).includes(name);
}

export type CheckAvailabilityInput = z.infer<typeof checkAvailabilityInputSchema>;
export type BookAppointmentInput = z.infer<typeof bookAppointmentInputSchema>;
export type SendSmsConfirmationInput = z.infer<typeof sendSmsConfirmationInputSchema>;

/** Reasons book_appointment can fail; returned to the LLM, never thrown. */
export const BOOKING_FAILURES = [
  "slot_taken",
  "outside_hours",
  "invalid_phone",
  "unknown_service",
  "in_the_past",
] as const;
export type BookingFailure = (typeof BOOKING_FAILURES)[number];

/**
 * Normalize a phone number to E.164. Bare 10-digit numbers are taken as US/Canada
 * (+1). Returns null if it cannot be a valid number.
 */
export function normalizePhone(input: string): string | null {
  const trimmed = input.trim();
  const digits = trimmed.replace(/\D/g, "");
  if (trimmed.startsWith("+"))
    return digits.length >= 8 && digits.length <= 15 ? `+${digits}` : null;
  if (digits.length === 10 && /^[2-9]/.test(digits)) return `+1${digits}`;
  if (digits.length === 11 && digits.startsWith("1") && /^[2-9]/.test(digits.slice(1))) {
    return `+${digits}`;
  }
  return null;
}

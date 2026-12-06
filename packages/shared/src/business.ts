import { z } from "zod";
import { isValidTimeZone, minutesOf, WEEKDAYS } from "./time";

// Per-tenant business settings, stored as jsonb on tenants.business_config.

const hhmm = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "must be HH:MM (24 h)");

export const openIntervalSchema = z
  .object({ open: hhmm, close: hhmm })
  .refine((i) => minutesOf(i.open) < minutesOf(i.close), "open must be before close");

export const serviceSchema = z.object({
  name: z.string().trim().min(1).max(60),
  durationMinutes: z.number().int().min(5).max(480),
});

export const businessConfigSchema = z.object({
  /** Bookable start times are this many minutes apart, from each opening time. */
  slotMinutes: z.number().int().min(5).max(240),
  /** Open intervals per weekday; an empty list means closed. */
  weeklyHours: z.object(
    Object.fromEntries(WEEKDAYS.map((d) => [d, z.array(openIntervalSchema).max(4)])) as Record<
      (typeof WEEKDAYS)[number],
      z.ZodArray<typeof openIntervalSchema>
    >,
  ),
  services: z.array(serviceSchema).min(1).max(20),
});

export type BusinessConfig = z.infer<typeof businessConfigSchema>;
export type Service = z.infer<typeof serviceSchema>;

export const timeZoneSchema = z.string().refine(isValidTimeZone, "unknown IANA time zone");

export const DEMO_TIME_ZONE = "America/Indiana/Indianapolis";

/** Demo Barbershop: open Tuesday to Saturday, 9:00 to 18:00. */
export const DEMO_BUSINESS_CONFIG: BusinessConfig = {
  slotMinutes: 15,
  weeklyHours: {
    mon: [],
    tue: [{ open: "09:00", close: "18:00" }],
    wed: [{ open: "09:00", close: "18:00" }],
    thu: [{ open: "09:00", close: "18:00" }],
    fri: [{ open: "09:00", close: "18:00" }],
    sat: [{ open: "09:00", close: "18:00" }],
    sun: [],
  },
  services: [
    { name: "haircut", durationMinutes: 30 },
    { name: "beard trim", durationMinutes: 15 },
    { name: "haircut and beard trim", durationMinutes: 45 },
  ],
};

/** Find a service by name, ignoring case and extra spaces. */
export function findService(config: BusinessConfig, name: string): Service | undefined {
  const want = name.trim().toLowerCase().replace(/\s+/g, " ");
  return config.services.find((s) => s.name.toLowerCase() === want);
}

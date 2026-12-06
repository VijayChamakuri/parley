import { z } from "zod";

export const scenarioIdSchema = z
  .string()
  .regex(/^\d{2}-[a-z0-9]+(?:-[a-z0-9]+)*$/)
  .max(64);
export const benchmarkRunIdSchema = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/);

export const scenarioSchema = z.strictObject({
  id: scenarioIdSchema,
  title: z.string().min(1).max(120),
  category: z.enum([
    "booking",
    "availability",
    "slot_taken",
    "outside_hours",
    "change_mind",
    "barge_in",
    "long_pause",
    "noise",
    "hang_up",
  ]),
  voice: z.string().min(1).max(80),
  noise: z.strictObject({
    type: z.enum(["none", "white", "pink", "babble"]),
    snr_db: z.number().min(0).max(40),
  }),
  caller_turns: z
    .array(
      z.strictObject({
        text: z.string().min(1).max(300),
        pause_before_ms: z.number().int().min(0).max(6000).optional(),
        barge_in_after_ms: z.number().int().min(0).max(6000).optional(),
        pause_mid_ms: z.number().int().min(100).max(2000).optional(),
        hang_up_after: z.boolean().optional(),
      }),
    )
    .min(1)
    .max(8),
  expect: z.strictObject({
    outcome: z.enum(["booked", "no_booking", "abandoned"]),
    booking: z
      .strictObject({
        service: z.string().min(1).max(60),
        weekday: z.enum([
          "monday",
          "tuesday",
          "wednesday",
          "thursday",
          "friday",
          "saturday",
          "sunday",
        ]),
        start: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
      })
      .optional(),
    max_agent_turns: z.number().int().min(1).max(20),
    must_not: z.array(z.enum(["second_booking", "booking", "sent_sms"])),
    offers_alternative: z.boolean().optional(),
  }),
});

export type Scenario = z.infer<typeof scenarioSchema>;

import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  bookAppointmentInputSchema,
  businessConfigSchema,
  checkAvailabilityInputSchema,
  DEMO_BUSINESS_CONFIG,
  findService,
  normalizePhone,
  sendSmsConfirmationInputSchema,
  timeZoneSchema,
} from "../src";

describe("business config", () => {
  it("accepts the demo config", () => {
    expect(businessConfigSchema.parse(DEMO_BUSINESS_CONFIG)).toEqual(DEMO_BUSINESS_CONFIG);
  });

  it.each([
    [
      "bad time",
      {
        ...DEMO_BUSINESS_CONFIG,
        weeklyHours: { ...DEMO_BUSINESS_CONFIG.weeklyHours, mon: [{ open: "9", close: "18:00" }] },
      },
    ],
    [
      "close before open",
      {
        ...DEMO_BUSINESS_CONFIG,
        weeklyHours: {
          ...DEMO_BUSINESS_CONFIG.weeklyHours,
          mon: [{ open: "18:00", close: "09:00" }],
        },
      },
    ],
    ["no services", { ...DEMO_BUSINESS_CONFIG, services: [] }],
    ["zero slot", { ...DEMO_BUSINESS_CONFIG, slotMinutes: 0 }],
  ])("rejects %s", (_label, value) => {
    expect(businessConfigSchema.safeParse(value).success).toBe(false);
  });

  it("finds services ignoring case and spacing", () => {
    expect(findService(DEMO_BUSINESS_CONFIG, "  Haircut ")?.durationMinutes).toBe(30);
    expect(findService(DEMO_BUSINESS_CONFIG, "Beard   Trim")?.durationMinutes).toBe(15);
    expect(findService(DEMO_BUSINESS_CONFIG, "perm")).toBeUndefined();
  });

  it("validates time zones", () => {
    expect(timeZoneSchema.safeParse("America/Indiana/Indianapolis").success).toBe(true);
    expect(timeZoneSchema.safeParse("Nowhere/Town").success).toBe(false);
  });
});

describe("tool inputs", () => {
  it("validates dates and date-times", () => {
    expect(
      checkAvailabilityInputSchema.safeParse({ service: "haircut", date: "2026-12-12" }).success,
    ).toBe(true);
    expect(
      checkAvailabilityInputSchema.safeParse({ service: "haircut", date: "12/12/2026" }).success,
    ).toBe(false);
    const ok = {
      service: "haircut",
      start: "2026-12-12T10:00",
      customer_name: "Sam",
      customer_phone: "317 555 0100",
    };
    expect(bookAppointmentInputSchema.safeParse(ok).success).toBe(true);
    expect(bookAppointmentInputSchema.safeParse({ ...ok, start: "2026-12-12 10:00" }).success).toBe(
      false,
    );
    expect(bookAppointmentInputSchema.safeParse({ ...ok, start: "2026-12-12T25:00" }).success).toBe(
      false,
    );
    expect(sendSmsConfirmationInputSchema.safeParse({ booking_id: "nope" }).success).toBe(false);
  });

  it("converts to JSON Schema with descriptions for the LLM", () => {
    const schema = z.toJSONSchema(bookAppointmentInputSchema) as {
      type: string;
      required: string[];
      properties: Record<string, { description?: string }>;
    };
    expect(schema.type).toBe("object");
    expect(schema.required.sort()).toEqual(["customer_name", "customer_phone", "service", "start"]);
    expect(schema.properties.start?.description).toContain("YYYY-MM-DDTHH:MM");
  });
});

describe("normalizePhone", () => {
  it.each([
    ["317 555 0100", "+13175550100"],
    ["(317) 555-0100", "+13175550100"],
    ["1-317-555-0100", "+13175550100"],
    ["+44 20 7946 0958", "+442079460958"],
  ])("%s -> %s", (input, expected) => {
    expect(normalizePhone(input)).toBe(expected);
  });

  it.each(["555 0100", "abc", "+12", "0317 555 0100", "117 555 0100"])("rejects %s", (input) => {
    expect(normalizePhone(input)).toBeNull();
  });
});

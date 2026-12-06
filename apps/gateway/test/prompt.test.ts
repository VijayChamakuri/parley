import { DEMO_BUSINESS_CONFIG } from "@parley/shared";
import { describe, expect, it } from "vitest";
import { buildSystemPrompt } from "../src/prompt";

describe("system prompt booking rules", () => {
  const prompt = buildSystemPrompt({
    id: "t",
    name: "Demo Barbershop",
    timeZone: "America/Indiana/Indianapolis",
    config: DEMO_BUSINESS_CONFIG,
    disclosureText: "This call may be recorded.",
  });

  it("asks for a missing day instead of choosing one (ADR 0008, 15-pause-time)", () => {
    expect(prompt).toMatch(/has not named a day, ask which day/);
    expect(prompt).toMatch(/never choose a day for them/);
  });

  // ADR 0009 rules, one test each.
  it("treats a name and number after an offered time as acceptance (05-first-beard)", () => {
    expect(prompt).toContain(
      "Once you have offered a specific time and the caller replies with their name and number without objecting, that is acceptance: call book_appointment immediately.",
    );
    expect(prompt).toContain('Do not ask "should I book it?"');
  });

  it("never re-asks for details the caller already gave", () => {
    expect(prompt).toContain(
      "Never re-ask for the service, day, time, name or number the caller already gave in this call.",
    );
    expect(prompt).toContain("Ask only for what is missing.");
  });

  it("never chooses a day or time, and offers free_starts when the time is missing", () => {
    expect(prompt).toContain("Never choose a day or time for the caller.");
    expect(prompt).toContain(
      "If the day is known but the time is missing, call check_availability and offer times from free_starts.",
    );
    // 15-pause-time: a dropped word leaves a dangling "at".
    expect(prompt).toContain('such as "at" with nothing after it, as missing');
  });

  it("never offers a day without a time (09-outside-hours)", () => {
    expect(prompt).toContain("Never offer a day without a time.");
    expect(prompt).toContain(
      "If the date is closed (open is false), say the shop is closed that day and offer one concrete time on next_open_date from next_open_starts.",
    );
  });

  it("checks a named day that is today or closed instead of asking which day was meant", () => {
    expect(prompt).toContain(
      "If the caller names a day that is today or a day the shop is closed, do not ask which day they meant: call check_availability for the day they named.",
    );
    expect(prompt).toContain(
      "Do both in the same reply; do not ask the caller to pick another day first.",
    );
  });

  it("only speaks times that came from a tool result", () => {
    expect(prompt).toContain("Only speak times that came from a tool result in this call.");
  });

  it("keeps the numbered procedure in order", () => {
    const steps = [...prompt.matchAll(/^(\d+)\. /gm)].map((m) => Number(m[1]));
    expect(steps).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  });
});

import { DEMO_BUSINESS_CONFIG } from "@parley/shared";
import { describe, expect, it } from "vitest";
import { buildSystemPrompt } from "../src/prompt";

describe("system prompt", () => {
  const prompt = buildSystemPrompt({
    id: "t",
    name: "Demo Barbershop",
    timeZone: "America/Indiana/Indianapolis",
    config: DEMO_BUSINESS_CONFIG,
  });

  it("asks for a missing day instead of choosing one (ADR 0008, 15-pause-time)", () => {
    expect(prompt).toMatch(/has not named a day, ask which day/);
    expect(prompt).toMatch(/never choose a day for them/);
  });
});

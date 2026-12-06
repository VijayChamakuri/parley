import { describe, expect, it } from "vitest";
import { buildAnthropicParams } from "../src/providers/anthropic";

// No network: only the request body the provider would send is checked.
const OPTIONS = { apiKey: "unused", model: "test-model" };
const signal = new AbortController().signal;

describe("Anthropic request", () => {
  it("marks the system prompt as cacheable and keeps per-turn context out of the cache", () => {
    const params = buildAnthropicParams(OPTIONS, {
      system: "You are the receptionist.",
      systemContext: "Today is Saturday.",
      messages: [{ role: "user", content: "hi" }],
      signal,
    });
    expect(params.system).toEqual([
      { type: "text", text: "You are the receptionist.", cache_control: { type: "ephemeral" } },
      { type: "text", text: "Today is Saturday." },
    ]);
    expect(params).not.toHaveProperty("tools");
    expect(params.model).toBe("test-model");
    expect(params.messages).toEqual([{ role: "user", content: "hi" }]);
  });

  it("marks the tool definitions as cacheable (breakpoint on the last tool)", () => {
    const schema = { type: "object", properties: { x: { type: "string" } }, required: ["x"] };
    const params = buildAnthropicParams(OPTIONS, {
      system: "s",
      tools: [
        { name: "a", description: "first", inputSchema: schema },
        { name: "b", description: "second", inputSchema: schema },
      ],
      messages: [{ role: "user", content: "hi" }],
      signal,
    });
    expect(params.tools).toEqual([
      { name: "a", description: "first", input_schema: schema },
      {
        name: "b",
        description: "second",
        input_schema: schema,
        cache_control: { type: "ephemeral" },
      },
    ]);
  });

  it("passes effort only when set", () => {
    const base = { system: "s", messages: [{ role: "user" as const, content: "hi" }], signal };
    expect(buildAnthropicParams(OPTIONS, base)).not.toHaveProperty("output_config");
    expect(buildAnthropicParams({ ...OPTIONS, effort: "low" }, base).output_config).toEqual({
      effort: "low",
    });
  });
});

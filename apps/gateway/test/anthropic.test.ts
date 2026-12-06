import { describe, expect, it } from "vitest";
import { buildAnthropicParams } from "../src/providers/anthropic";
import type { LlmRequest } from "../src/providers/types";
import { toolDefinitions } from "../src/tools/toolbox";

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

  it("reuses the cacheable system and tool prefix for an availability follow-up", () => {
    const request: LlmRequest = {
      system: "You are the receptionist.",
      systemContext: "Today is Saturday.",
      tools: toolDefinitions(),
      toolChoice: "auto",
      messages: [{ role: "user", content: "Is Tuesday at ten open?" }],
      signal,
    };
    const first = buildAnthropicParams(OPTIONS, request);
    const followUp = buildAnthropicParams(OPTIONS, {
      ...request,
      messages: [
        ...request.messages,
        {
          role: "assistant",
          content: [{ type: "tool_use", id: "lookup", name: "check_availability", input: {} }],
        },
        {
          role: "user",
          content: [{ type: "tool_result", toolUseId: "lookup", content: '{"ok":true}' }],
        },
      ],
    });
    expect(followUp.system).toEqual(first.system);
    expect(followUp.tools).toEqual(first.tools);
    expect(followUp.tool_choice).toEqual(first.tool_choice);
    expect(followUp.messages).toHaveLength(3);
  });

  it("passes effort only when set", () => {
    const base = { system: "s", messages: [{ role: "user" as const, content: "hi" }], signal };
    expect(buildAnthropicParams(OPTIONS, base)).not.toHaveProperty("output_config");
    expect(buildAnthropicParams({ ...OPTIONS, effort: "low" }, base).output_config).toEqual({
      effort: "low",
    });
  });

  it("maps tool use and tool results, and sends provider content back verbatim", () => {
    const raw = [
      { type: "thinking", thinking: "", signature: "sig" },
      { type: "tool_use", id: "toolu_1", name: "a", input: { x: "1" } },
    ];
    const params = buildAnthropicParams(OPTIONS, {
      system: "s",
      tools: [{ name: "a", description: "d", inputSchema: { type: "object" } }],
      toolChoice: "none",
      messages: [
        { role: "user", content: "hi" },
        {
          role: "assistant",
          content: [{ type: "tool_use", id: "toolu_1", name: "a", input: { x: "1" } }],
          providerContent: raw,
        },
        {
          role: "user",
          content: [
            { type: "tool_result", toolUseId: "toolu_1", content: '{"ok":false}', isError: true },
            { type: "text", text: "and also" },
          ],
        },
      ],
      signal,
    });
    expect(params.tool_choice).toEqual({ type: "none" });
    expect(params.messages).toEqual([
      { role: "user", content: "hi" },
      { role: "assistant", content: raw },
      {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "toolu_1", content: '{"ok":false}', is_error: true },
          { type: "text", text: "and also" },
        ],
      },
    ]);
  });
});

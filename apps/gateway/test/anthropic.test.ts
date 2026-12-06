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
    expect(params.messages).toEqual([
      {
        role: "user",
        content: [{ type: "text", text: "hi", cache_control: { type: "ephemeral" } }],
      },
    ]);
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

  it("sends no sampling parameters: API version 2026-10-21 rejects them on every model (ADR 0009)", () => {
    const params = buildAnthropicParams(
      { ...OPTIONS, effort: "low" },
      {
        system: "s",
        tools: toolDefinitions(),
        messages: [{ role: "user", content: "hi" }],
        signal,
      },
    );
    for (const key of ["temperature", "top_p", "top_k"]) expect(params).not.toHaveProperty(key);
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
          { type: "text", text: "and also", cache_control: { type: "ephemeral" } },
        ],
      },
    ]);
  });

  describe("incremental caching (ADR 0008)", () => {
    const cacheMarks = (params: ReturnType<typeof buildAnthropicParams>) =>
      JSON.stringify(params).split('"cache_control"').length - 1;
    const turn: LlmRequest = {
      system: "s",
      systemContext: "Today is Saturday.",
      tools: toolDefinitions(),
      messages: [
        { role: "user", content: "Is Tuesday at ten open?" },
        {
          role: "assistant",
          content: [{ type: "tool_use", id: "lookup", name: "check_availability", input: {} }],
        },
        {
          role: "user",
          content: [{ type: "tool_result", toolUseId: "lookup", content: '{"ok":true}' }],
        },
      ],
      signal,
    };

    it("puts a breakpoint on the last message and keeps the tool and system breakpoints", () => {
      const params = buildAnthropicParams(OPTIONS, turn);
      expect(params.messages.at(-1)).toEqual({
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "lookup",
            content: '{"ok":true}',
            cache_control: { type: "ephemeral" },
          },
        ],
      });
      expect(params.messages.slice(0, -1)).toEqual([
        { role: "user", content: "Is Tuesday at ten open?" },
        {
          role: "assistant",
          content: [{ type: "tool_use", id: "lookup", name: "check_availability", input: {} }],
        },
      ]);
      expect(params.tools?.at(-1)).toHaveProperty("cache_control");
      expect(params.system).toEqual([
        { type: "text", text: "s", cache_control: { type: "ephemeral" } },
        { type: "text", text: "Today is Saturday." },
      ]);
      // tools, system and last message: within the API's limit of four.
      expect(cacheMarks(params)).toBe(3);
    });

    it("leaves earlier messages unmarked so the previous request's prefix matches", () => {
      const next = buildAnthropicParams(OPTIONS, {
        ...turn,
        messages: [
          ...turn.messages,
          { role: "assistant", content: "Tuesday at ten is open." },
          { role: "user", content: "Great, book it." },
        ],
      });
      expect(next.messages[2]).toEqual({
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "lookup", content: '{"ok":true}' }],
      });
      expect(cacheMarks(next)).toBe(3);
    });

    it("marks the last cacheable block of verbatim provider content, never a thinking block", () => {
      const raw = [
        { type: "text", text: "Let me check." },
        { type: "thinking", thinking: "", signature: "sig" },
      ];
      const params = buildAnthropicParams(OPTIONS, {
        system: "s",
        messages: [
          { role: "user", content: "hi" },
          { role: "assistant", content: "Let me check.", providerContent: raw },
        ],
        signal,
      });
      expect(params.messages.at(-1)).toEqual({
        role: "assistant",
        content: [
          { type: "text", text: "Let me check.", cache_control: { type: "ephemeral" } },
          { type: "thinking", thinking: "", signature: "sig" },
        ],
      });
      expect(raw[0]).not.toHaveProperty("cache_control");
    });
  });
});

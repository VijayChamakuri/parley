import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config";
import {
  AnthropicLlm,
  type AnthropicOptions,
  buildAnthropicParams,
  modelSupportsEffort,
} from "../src/providers/anthropic";
import { anthropicEffort, anthropicThinking } from "../src/providers/router";
import type { LlmEvent, LlmRequest } from "../src/providers/types";
import { SentenceSplitter } from "../src/sentences";

// Latency round 3 (ADR 0012): effort, max tokens and thinking params, the
// provider's early tool events, the clause splitter, and every flag's off value.

const DB = "postgres://fixture@localhost:5433/parley";
const REQUEST: LlmRequest = {
  system: "You are a receptionist.",
  messages: [{ role: "user", content: "Hi" }],
  signal: new AbortController().signal,
};

describe("effort, max tokens and thinking", () => {
  it("defaults effort to low only for models whose API documents effort", () => {
    const config = loadConfig({ DATABASE_URL_APP: DB });
    expect(modelSupportsEffort("claude-haiku-5-5")).toBe(true);
    expect(anthropicEffort(config, "claude-haiku-5-5")).toBe("low");
    expect(anthropicEffort(config, "claude-sonnet-5-5")).toBe("low");
    // Claude Haiku 4.5 has no effort parameter: send nothing.
    expect(modelSupportsEffort("claude-haiku-4-5")).toBe(false);
    expect(anthropicEffort(config, "claude-haiku-4-5")).toBeUndefined();
  });

  it("chooses documented reduced thinking on default-thinking voice models", () => {
    const config = loadConfig({ DATABASE_URL_APP: DB });
    expect(anthropicThinking(config, "claude-haiku-5-5")).toBe("disabled");
    expect(anthropicThinking(config, "claude-sonnet-5-5")).toBe("between_tools");
    expect(anthropicThinking(config, "claude-opus-5-5")).toBe("adaptive");
    expect(anthropicEffort(config, "claude-sonnet-4-6")).toBe("low");
  });

  it("an empty ANTHROPIC_EFFORT sends nothing; an explicit one is sent as is", () => {
    expect(
      anthropicEffort(
        loadConfig({ DATABASE_URL_APP: DB, ANTHROPIC_EFFORT: "" }),
        "claude-haiku-5-5",
      ),
    ).toBeUndefined();
    expect(
      anthropicEffort(
        loadConfig({ DATABASE_URL_APP: DB, ANTHROPIC_EFFORT: "medium" }),
        "claude-haiku-5-5",
      ),
    ).toBe("medium");
  });

  it("puts effort, max_tokens and thinking in the request only as configured", () => {
    const opts: AnthropicOptions = { apiKey: "k", model: "claude-haiku-5-5" };
    const plain = buildAnthropicParams(opts, REQUEST);
    expect(plain.max_tokens).toBe(4096);
    expect(plain).not.toHaveProperty("output_config");
    expect(plain).not.toHaveProperty("thinking");
    const voice = buildAnthropicParams(
      { ...opts, effort: "low", maxTokens: 1024, thinking: "disabled" },
      REQUEST,
    );
    expect(voice).toMatchObject({
      max_tokens: 1024,
      output_config: { effort: "low" },
      thinking: { type: "disabled" },
    });
    expect(buildAnthropicParams({ ...opts, thinking: "between_tools" }, REQUEST)).toMatchObject({
      thinking: { type: "between_tools" },
    });
    expect(buildAnthropicParams({ ...opts, thinking: "adaptive" }, REQUEST)).not.toHaveProperty(
      "thinking",
    );
  });

  it("refuses to turn thinking off at effort xhigh or max, as the API does", () => {
    expect(() =>
      loadConfig({ DATABASE_URL_APP: DB, ANTHROPIC_THINKING: "disabled", ANTHROPIC_EFFORT: "max" }),
    ).toThrow(/ANTHROPIC_THINKING/);
    expect(
      loadConfig({ DATABASE_URL_APP: DB, ANTHROPIC_THINKING: "disabled", ANTHROPIC_EFFORT: "high" })
        .ANTHROPIC_THINKING,
    ).toBe("disabled");
  });
});

describe("every round-3 flag has an off value that restores the M6 behavior", () => {
  it("defaults on; each can be turned off", () => {
    const on = loadConfig({ DATABASE_URL_APP: DB });
    expect(on).toMatchObject({
      EARLY_TOOL_START: true,
      SPECULATIVE_LLM: true,
      END_OF_TURN_COMPLETE_MS: 250,
      TEMPLATE_HOLD_MS: 300,
      TTS_KEEP_WARM: true,
      EARLY_CLAUSE: true,
      FILLER_TIMING: true,
      ANTHROPIC_MAX_TOKENS: 1024,
      ANTHROPIC_THINKING: "auto",
    });
    const off = loadConfig({
      DATABASE_URL_APP: DB,
      EARLY_TOOL_START: "false",
      SPECULATIVE_LLM: "false",
      END_OF_TURN_COMPLETE_MS: "0",
      TEMPLATE_HOLD_MS: "0",
      TTS_KEEP_WARM: "false",
      EARLY_CLAUSE: "false",
      FILLER_TIMING: "false",
      ANTHROPIC_MAX_TOKENS: "4096",
      ANTHROPIC_EFFORT: "",
      ANTHROPIC_THINKING: "adaptive",
    });
    expect(off).toMatchObject({
      EARLY_TOOL_START: false,
      SPECULATIVE_LLM: false,
      END_OF_TURN_COMPLETE_MS: 0,
      TEMPLATE_HOLD_MS: 0,
      TTS_KEEP_WARM: false,
      EARLY_CLAUSE: false,
      FILLER_TIMING: false,
      ANTHROPIC_MAX_TOKENS: 4096,
    });
    // M6 sent no effort, 4096 max tokens and no thinking setting.
    expect(anthropicEffort(off, "claude-haiku-5-5")).toBeUndefined();
    expect(anthropicThinking(off, "claude-haiku-5-5")).toBe("adaptive");
    const m6 = buildAnthropicParams(
      { apiKey: "k", model: "claude-haiku-5-5", maxTokens: off.ANTHROPIC_MAX_TOKENS },
      REQUEST,
    );
    expect(m6.max_tokens).toBe(4096);
    expect(m6).not.toHaveProperty("output_config");
  });
});

describe("Anthropic provider: tool calls at content_block_stop (EARLY_TOOL_START)", () => {
  /** A fake SDK stream: raw events, a growing snapshot, and finalMessage. */
  function fakeClient() {
    const toolBlock = {
      type: "tool_use",
      id: "toolu_1",
      name: "check_availability",
      input: { service: "haircut", date: "2030-01-05" },
    };
    const thinking = { type: "thinking", thinking: "", signature: "sig" };
    const text = { type: "text", text: "Let me check." };
    const content: unknown[] = [];
    const events = [
      { type: "message_start", apply: () => {} },
      {
        type: "content_block_start",
        index: 0,
        content_block: thinking,
        apply: () => content.push(thinking),
      },
      { type: "content_block_stop", index: 0, apply: () => {} },
      {
        type: "content_block_start",
        index: 1,
        content_block: { type: "text", text: "" },
        apply: () => content.push({ ...text }),
      },
      {
        type: "content_block_delta",
        index: 1,
        delta: { type: "text_delta", text: "Let me check." },
        apply: () => {},
      },
      { type: "content_block_stop", index: 1, apply: () => {} },
      {
        type: "content_block_start",
        index: 2,
        content_block: { ...toolBlock, input: {} },
        apply: () => content.push(toolBlock),
      },
      { type: "content_block_stop", index: 2, apply: () => {} },
      { type: "message_delta", apply: () => {} },
      { type: "message_stop", apply: () => {} },
    ];
    const final = {
      content: [thinking, text, toolBlock],
      stop_reason: "tool_use",
      usage: {
        input_tokens: 10,
        output_tokens: 42,
        cache_read_input_tokens: 0,
        cache_creation_input_tokens: 0,
      },
    };
    return {
      messages: {
        stream: () => {
          let onEvent:
            | ((
                event: unknown,
                snapshot: { content: unknown[]; usage: typeof final.usage },
              ) => void)
            | undefined;
          const s = {
            on(_name: "streamEvent", listener: typeof onEvent) {
              onEvent = listener;
            },
            async *[Symbol.asyncIterator]() {
              // The SDK queues events while continuing to mutate its snapshot.
              // Leave currentMessage unavailable by the time the iterator reads them.
              const raw = events.map(({ apply, ...event }) => {
                apply();
                onEvent?.(event, { content, usage: final.usage });
                return event;
              });
              yield* raw;
            },
            finalMessage: async () => final,
          };
          return s;
        },
      },
    };
  }

  async function collect(early: boolean, onTiming?: LlmRequest["onTiming"]): Promise<LlmEvent[]> {
    const llm = new AnthropicLlm({ apiKey: "k", model: "claude-haiku-5-5", earlyToolUse: early });
    (llm as unknown as { client: unknown }).client = fakeClient();
    const out: LlmEvent[] = [];
    for await (const e of llm.stream({ ...REQUEST, onTiming })) out.push(e);
    return out;
  }

  it("measures the raw tool and message stops even with early execution off", async () => {
    const timing: unknown[] = [];
    await collect(false, (event) => timing.push(event));
    expect(timing).toEqual([
      { type: "first_event" },
      { type: "thinking" },
      { type: "first_text" },
      { type: "tool_ready" },
      { type: "message_stop", outputTokens: 42 },
    ]);
  });

  it("yields the tool call once, before end, with the complete blocks so far", async () => {
    const events = await collect(true);
    const types = events.map((e) => e.type);
    expect(types[0]).toBe("start");
    expect(types.filter((t) => t === "tool_use")).toHaveLength(1);
    expect(types.indexOf("tool_use")).toBeLessThan(types.indexOf("end"));
    const use = events.find((e) => e.type === "tool_use");
    expect(use?.type === "tool_use" && use.partial?.providerContent).toEqual([
      { type: "thinking", thinking: "", signature: "sig" },
      { type: "text", text: "Let me check." },
      {
        type: "tool_use",
        id: "toolu_1",
        name: "check_availability",
        input: { service: "haircut", date: "2030-01-05" },
      },
    ]);
    const end = events.at(-1);
    expect(end).toMatchObject({ type: "end", outputTokens: 42, thinkingBlocks: 1 });
    // History still gets the full final content from finalMessage, thinking block included.
    expect(
      end?.type === "end" && (end.message.providerContent as { type: string }[]).map((b) => b.type),
    ).toEqual(["thinking", "text", "tool_use"]);
  });

  it("off (the M6 behavior): the tool call comes from finalMessage, after the stream", async () => {
    const events = await collect(false);
    const types = events.map((e) => e.type);
    expect(types.filter((t) => t === "tool_use")).toHaveLength(1);
    expect(types.slice(-2)).toEqual(["tool_use", "end"]);
    const use = events.find((e) => e.type === "tool_use");
    expect(use?.type === "tool_use" && use.partial).toBeUndefined();
  });
});

describe("EARLY_CLAUSE: the first clause is released at a natural break", () => {
  const firstRelease = (splitter: SentenceSplitter, tokens: string[]) => {
    for (const [i, token] of tokens.entries()) {
      const out = splitter.push(token);
      if (out.length) return { at: i, text: out[0] };
    }
    return null;
  };
  const tokens = "I can help with that; let me look at Saturday for you.".match(/\S+\s*/g) ?? [];

  it("releases at a semicolon with three words, before the sentence ends", () => {
    expect(firstRelease(new SentenceSplitter({ clauseBreaks: true }), tokens)).toEqual({
      at: 4,
      text: "I can help with that;",
    });
  });

  it("off (the M6 behavior): waits for the whole sentence", () => {
    expect(firstRelease(new SentenceSplitter(), tokens)).toBeNull();
  });

  it("never breaks a time like 10:30", () => {
    const s = new SentenceSplitter({ clauseBreaks: true });
    expect(s.push("We open at 10:30 tomorrow ")).toEqual([]);
  });
});

import Anthropic from "@anthropic-ai/sdk";
import type {
  LlmContentBlock,
  LlmEvent,
  LlmMessage,
  LlmProvider,
  LlmRequest,
  LlmStopReason,
} from "./types";

// Anthropic Messages API, streamed through the official SDK. Text deltas
// stream as they arrive; tool calls are taken complete from finalMessage().
// The raw assistant content (including any thinking blocks) is kept on the
// message as providerContent and sent back unchanged in later rounds, as the
// API requires for tool use with thinking.

export interface AnthropicOptions {
  apiKey: string;
  model: string;
  effort?: "low" | "medium" | "high" | "xhigh" | "max";
  /** Includes any thinking tokens, so not small; the system prompt keeps replies short. */
  maxTokens?: number;
}

export class AnthropicLlm implements LlmProvider {
  readonly name = "anthropic";
  readonly model: string;
  private readonly client: Anthropic;

  constructor(private readonly options: AnthropicOptions) {
    this.model = options.model;
    // No retries: a voice turn cannot wait for backoff, and a retried
    // request after barge-in would be wasted money.
    this.client = new Anthropic({ apiKey: options.apiKey, maxRetries: 0 });
  }

  async *stream(request: LlmRequest): AsyncIterable<LlmEvent> {
    const params = buildAnthropicParams(this.options, request);
    request.onRequestSent?.();
    const stream = this.client.messages.stream(params, {
      signal: request.signal,
    });
    for await (const event of stream) {
      if (event.type === "content_block_start" && event.content_block.type === "tool_use") {
        yield { type: "tool_use_start", name: event.content_block.name };
      } else if (event.type === "content_block_delta" && event.delta.type === "text_delta") {
        yield { type: "text", text: event.delta.text };
      }
    }
    const final = await stream.finalMessage();
    const blocks: LlmContentBlock[] = [];
    for (const block of final.content) {
      if (block.type === "text") {
        blocks.push({ type: "text", text: block.text });
      } else if (block.type === "tool_use") {
        blocks.push({ type: "tool_use", id: block.id, name: block.name, input: block.input });
        yield { type: "tool_use", id: block.id, name: block.name, input: block.input };
      }
    }
    yield {
      type: "end",
      stopReason: stopReason(final.stop_reason),
      message: { role: "assistant", content: blocks, providerContent: final.content },
      usage: {
        input_tokens: final.usage.input_tokens,
        cache_read_input_tokens: final.usage.cache_read_input_tokens ?? 0,
        cache_creation_input_tokens: final.usage.cache_creation_input_tokens ?? 0,
      },
    };
  }
}

function stopReason(reason: string | null): LlmStopReason {
  switch (reason) {
    case "end_turn":
    case "tool_use":
    case "max_tokens":
    case "refusal":
      return reason;
    default:
      return "other";
  }
}

function toAnthropicBlock(b: LlmContentBlock): Anthropic.ContentBlockParam {
  if (b.type === "text") return { type: "text", text: b.text };
  if (b.type === "tool_use") return { type: "tool_use", id: b.id, name: b.name, input: b.input };
  return {
    type: "tool_result",
    tool_use_id: b.toolUseId,
    content: b.content,
    ...(b.isError ? { is_error: true } : {}),
  };
}

/** Parley messages to SDK params; assistant messages we got from the API go back verbatim. */
export function toAnthropicMessages(messages: LlmMessage[]): Anthropic.MessageParam[] {
  return messages.map((m) => {
    if (m.providerContent !== undefined) {
      return { role: m.role, content: m.providerContent as Anthropic.ContentBlockParam[] };
    }
    if (typeof m.content === "string") return { role: m.role, content: m.content };
    return {
      role: m.role,
      content: m.content.map(toAnthropicBlock),
    };
  });
}

const CACHE = { type: "ephemeral" } as const;

/** Block types that accept cache_control; thinking blocks do not. */
const CACHEABLE = new Set(["text", "image", "document", "tool_use", "tool_result"]);

/** Put a cache breakpoint on the last cacheable block of the last message. */
export function withLastMessageCached(
  messages: Anthropic.MessageParam[],
): Anthropic.MessageParam[] {
  const last = messages.at(-1);
  if (!last) return messages;
  const blocks: Anthropic.ContentBlockParam[] =
    typeof last.content === "string" ? [{ type: "text", text: last.content }] : [...last.content];
  const at = blocks.findLastIndex((b) => CACHEABLE.has(b.type));
  if (at === -1) return messages;
  blocks[at] = { ...blocks[at], cache_control: CACHE } as Anthropic.ContentBlockParam;
  return [...messages.slice(0, -1), { ...last, content: blocks } as Anthropic.MessageParam];
}

/**
 * The request body, kept pure so tests can check it without the network.
 *
 * Prompt caching: tools render before system, so a cache breakpoint on the
 * last tool caches the tool definitions, and one on the stable system block
 * caches tools plus system. Per-turn context (the current date and time) goes
 * in a second system block after the breakpoint so it never invalidates the
 * cache. Anthropic only caches prefixes above a model-specific minimum
 * length; shorter prefixes are sent normally.
 *
 * Incremental caching (ADR 0008): a third breakpoint on the last message
 * caches the conversation so far, so the next request (the next tool round or
 * turn) reads it back. Three breakpoints stay within the API's limit of four.
 */
export function buildAnthropicParams(
  options: AnthropicOptions,
  { system, systemContext, tools, toolChoice, messages }: LlmRequest,
): Anthropic.MessageStreamParams {
  const systemBlocks: Anthropic.TextBlockParam[] = [
    { type: "text", text: system, cache_control: CACHE },
  ];
  if (systemContext) systemBlocks.push({ type: "text", text: systemContext });

  const toolParams: Anthropic.Tool[] | undefined = tools?.map((tool, i) => ({
    name: tool.name,
    description: tool.description,
    input_schema: tool.inputSchema as Anthropic.Tool.InputSchema,
    ...(i === tools.length - 1 ? { cache_control: CACHE } : {}),
  }));

  return {
    model: options.model,
    max_tokens: options.maxTokens ?? 4096,
    system: systemBlocks,
    ...(toolParams?.length ? { tools: toolParams } : {}),
    ...(toolParams?.length && toolChoice === "none" ? { tool_choice: { type: "none" } } : {}),
    messages: withLastMessageCached(toAnthropicMessages(messages)),
    ...(options.effort ? { output_config: { effort: options.effort } } : {}),
  };
}

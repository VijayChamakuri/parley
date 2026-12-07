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
// stream as they arrive. Tool calls are yielded when their block is complete
// (content_block_stop, ADR 0012) or, with early tool start off, from
// finalMessage() as before. The raw assistant content (including any thinking
// blocks) is kept on the message as providerContent and sent back unchanged in
// later rounds, as the API requires for tool use with thinking.

export type Effort = "low" | "medium" | "high" | "xhigh" | "max";

/**
 * Thinking for voice (ADR 0012). "adaptive" sends nothing (the model's
 * default, today's behavior). "disabled" sends {type: "disabled"}, which
 * Claude Haiku 5.5 and Claude Opus 5 accept at effort high or below.
 * "between_tools" sends {type: "between_tools"}, Claude Sonnet 5.5's way to
 * turn thinking off at effort high or below. Claude Opus 5.5 cannot turn
 * thinking off.
 */
export type ThinkingMode = "adaptive" | "disabled" | "between_tools";

export interface AnthropicOptions {
  apiKey: string;
  model: string;
  /** Sent as output_config.effort; undefined sends nothing. */
  effort?: Effort;
  /** Includes any thinking tokens (ANTHROPIC_MAX_TOKENS). Default 4096. */
  maxTokens?: number;
  thinking?: ThinkingMode;
  /** Yield each tool call at its content_block_stop (EARLY_TOOL_START). Default false. */
  earlyToolUse?: boolean;
}

/**
 * Models whose documented API accepts output_config.effort (Claude API model
 * catalog, ADR 0012). Anything else gets no effort unless ANTHROPIC_EFFORT is
 * set explicitly: Claude Haiku 4.5, for one, has no effort parameter.
 */
const EFFORT_MODEL =
  /^claude-(?:haiku-5-5|sonnet-(?:5-5|5|4-6)|opus-(?:5-5|5|4-[5-8])|fable-5(?:-[12])?|mythos-(?:5(?:-[12])?|preview))(?:-(?:latest|\d{8}))?$/;

export function modelSupportsEffort(model: string): boolean {
  return EFFORT_MODEL.test(model);
}

export class AnthropicLlm implements LlmProvider {
  readonly name = "anthropic";
  readonly model: string;
  readonly effort: string | null;
  private readonly client: Anthropic;

  constructor(private readonly options: AnthropicOptions) {
    this.model = options.model;
    this.effort = options.effort ?? null;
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
    const early = this.options.earlyToolUse === true;
    const yielded = new Set<string>();
    const completedTools = new Map<number, Extract<LlmEvent, { type: "tool_use" }>>();
    // The SDK iterator can lag behind its mutable currentMessage. Capture
    // the parsed prefix synchronously with the event that completed it.
    stream.on("streamEvent", (event, snapshot) => {
      if (event.type === "message_start") {
        request.onTiming?.({ type: "first_event" });
      } else if (
        event.type === "content_block_start" &&
        ["thinking", "redacted_thinking"].includes(event.content_block.type)
      ) {
        request.onTiming?.({ type: "thinking" });
      } else if (event.type === "content_block_delta" && event.delta.type === "text_delta") {
        request.onTiming?.({ type: "first_text" });
      } else if (event.type === "content_block_stop") {
        const block = snapshot.content[event.index];
        if (block?.type !== "tool_use") return;
        request.onTiming?.({ type: "tool_ready" });
        if (early) {
          const completed = structuredClone(snapshot.content.slice(0, event.index + 1));
          completedTools.set(event.index, {
            type: "tool_use",
            id: block.id,
            name: block.name,
            input: block.input,
            partial: {
              role: "assistant",
              content: toBlocks(completed),
              providerContent: completed,
            },
          });
        }
      } else if (event.type === "message_stop") {
        request.onTiming?.({ type: "message_stop", outputTokens: snapshot.usage.output_tokens });
      }
    });
    for await (const event of stream) {
      if (event.type === "message_start") {
        yield { type: "start" };
      } else if (event.type === "content_block_start" && event.content_block.type === "tool_use") {
        yield { type: "tool_use_start", name: event.content_block.name };
      } else if (event.type === "content_block_delta" && event.delta.type === "text_delta") {
        yield { type: "text", text: event.delta.text };
      } else if (event.type === "content_block_stop") {
        const tool = completedTools.get(event.index);
        completedTools.delete(event.index);
        if (tool && !yielded.has(tool.id)) {
          yielded.add(tool.id);
          yield tool;
        }
      }
    }
    const final = await stream.finalMessage();
    for (const block of final.content) {
      if (block.type === "tool_use" && !yielded.has(block.id)) {
        yield { type: "tool_use", id: block.id, name: block.name, input: block.input };
      }
    }
    yield {
      type: "end",
      stopReason: stopReason(final.stop_reason),
      message: {
        role: "assistant",
        content: toBlocks(final.content),
        providerContent: final.content,
      },
      usage: {
        input_tokens: final.usage.input_tokens,
        cache_read_input_tokens: final.usage.cache_read_input_tokens ?? 0,
        cache_creation_input_tokens: final.usage.cache_creation_input_tokens ?? 0,
      },
      outputTokens: final.usage.output_tokens,
      thinkingBlocks: final.content.filter(
        (b) => b.type === "thinking" || b.type === "redacted_thinking",
      ).length,
    };
  }
}

/** Text and tool_use blocks in Parley's shape; thinking stays in providerContent only. */
function toBlocks(content: readonly Anthropic.ContentBlock[]): LlmContentBlock[] {
  const blocks: LlmContentBlock[] = [];
  for (const block of content) {
    if (block.type === "text") blocks.push({ type: "text", text: block.text });
    else if (block.type === "tool_use") {
      blocks.push({ type: "tool_use", id: block.id, name: block.name, input: block.input });
    }
  }
  return blocks;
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

  const thinking: { thinking?: Anthropic.ThinkingConfigParam } =
    options.thinking === "disabled"
      ? { thinking: { type: "disabled" } }
      : options.thinking === "between_tools"
        ? { thinking: { type: "between_tools" } }
        : {};

  return {
    model: options.model,
    max_tokens: options.maxTokens ?? 4096,
    system: systemBlocks,
    ...(toolParams?.length ? { tools: toolParams } : {}),
    ...(toolParams?.length && toolChoice === "none" ? { tool_choice: { type: "none" } } : {}),
    messages: withLastMessageCached(toAnthropicMessages(messages)),
    ...(options.effort ? { output_config: { effort: options.effort } } : {}),
    ...thinking,
  };
}

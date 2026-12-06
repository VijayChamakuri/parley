import Anthropic from "@anthropic-ai/sdk";
import type { LlmProvider, LlmRequest } from "./types";

// Anthropic Messages API, streamed through the official SDK. Only text deltas
// are forwarded; thinking blocks (if the model emits them) are skipped.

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

  async *stream(request: LlmRequest): AsyncIterable<string> {
    const stream = this.client.messages.stream(buildAnthropicParams(this.options, request), {
      signal: request.signal,
    });
    for await (const event of stream) {
      if (event.type === "content_block_delta" && event.delta.type === "text_delta") {
        yield event.delta.text;
      }
    }
  }
}

const CACHE = { type: "ephemeral" } as const;

/**
 * The request body, kept pure so tests can check it without the network.
 *
 * Prompt caching: tools render before system, so a cache breakpoint on the
 * last tool caches the tool definitions, and one on the stable system block
 * caches tools plus system. Per-turn context (the current date and time) goes
 * in a second system block after the breakpoint so it never invalidates the
 * cache. Anthropic only caches prefixes above a model-specific minimum
 * length; shorter prefixes are sent normally.
 */
export function buildAnthropicParams(
  options: AnthropicOptions,
  { system, systemContext, tools, messages }: LlmRequest,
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
    messages,
    ...(options.effort ? { output_config: { effort: options.effort } } : {}),
  };
}

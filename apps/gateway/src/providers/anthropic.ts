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

  async *stream({ system, messages, signal }: LlmRequest): AsyncIterable<string> {
    const stream = this.client.messages.stream(
      {
        model: this.model,
        max_tokens: this.options.maxTokens ?? 4096,
        system,
        messages,
        ...(this.options.effort ? { output_config: { effort: this.options.effort } } : {}),
      },
      { signal },
    );
    for await (const event of stream) {
      if (event.type === "content_block_delta" && event.delta.type === "text_delta") {
        yield event.delta.text;
      }
    }
  }
}

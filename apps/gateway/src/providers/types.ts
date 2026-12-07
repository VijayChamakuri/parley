// Provider interfaces for the voice pipeline. Each has a deterministic fake
// (the default, $0) and a real implementation behind PARLEY_PROVIDERS=real.

import type { AudioFormat, EotReason, EotTrigger, LlmUsage } from "@parley/shared";

// ---- ASR ------------------------------------------------------------------

export interface TranscriptEvent {
  text: string;
  /** Start of the first word, in ms from the first audio written. */
  audioStartOffsetMs?: number;
}

export interface AsrEvents {
  /** Caller speech began. audioOffsetMs is measured from the first audio written. */
  onSpeechStarted(event: { audioOffsetMs?: number }): void;
  /**
   * Interim transcript of the current utterance. audioStartOffsetMs is where
   * its first word starts in the audio stream, when the ASR reports it.
   */
  onPartial(event: TranscriptEvent): void;
  /** A finalized transcript segment. A turn may have several. */
  onFinal(event: TranscriptEvent): void;
  /**
   * The caller finished their turn. speechEndAudioOffsetMs is when speech
   * stopped; trigger says which end-of-turn signal fired (see end-of-turn.ts).
   */
  onEndOfTurn(event: {
    speechEndAudioOffsetMs?: number;
    trigger: EotTrigger;
    /** ADR 0012: why the turn ended (continuation window included) and the wait after the last final. */
    reason?: EotReason;
    waitMs?: number | null;
  }): void;
  onError(error: Error): void;
}

export interface AsrStream {
  /** Mono audio in the call's format. */
  write(pcm: Uint8Array): void;
  close(): Promise<void>;
}

export interface AsrProvider {
  readonly name: string;
  start(events: AsrEvents, format: AudioFormat): AsrStream;
}

// ---- LLM ------------------------------------------------------------------

export type LlmContentBlock =
  | { type: "text"; text: string }
  | { type: "tool_use"; id: string; name: string; input: unknown }
  | { type: "tool_result"; toolUseId: string; content: string; isError?: boolean };

export interface LlmMessage {
  role: "user" | "assistant";
  content: string | LlmContentBlock[];
  /**
   * The provider's own content blocks for an assistant message it produced
   * (for example Anthropic thinking blocks), sent back unchanged on later
   * requests. Other providers ignore it.
   */
  providerContent?: unknown;
}

/** A tool the LLM may call. inputSchema is JSON Schema for the input object. */
export interface LlmToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export type LlmTimingEvent =
  | { type: "first_event" | "first_text" | "tool_ready" | "thinking" }
  | { type: "message_stop"; outputTokens?: number };

export interface LlmRequest {
  /** Stable instructions. Providers may cache this across turns. */
  system: string;
  /** Per-turn context (for example the current date and time); never cached. */
  systemContext?: string;
  tools?: LlmToolDefinition[];
  /** "none" forbids tool calls (used after the last allowed tool round). Default "auto". */
  toolChoice?: "auto" | "none";
  messages: LlmMessage[];
  /** Fired by the provider immediately before dispatching the request. */
  onRequestSent?: () => void;
  /** Provider milestones independent of when the pipeline releases an event. */
  onTiming?: (event: LlmTimingEvent) => void;
  /** Aborting must stop the stream promptly and release the request. */
  signal: AbortSignal;
}

export type LlmStopReason = "end_turn" | "tool_use" | "max_tokens" | "refusal" | "other";

/** One request is one round: text and tool calls stream, then exactly one end event. */
export type LlmEvent =
  /**
   * ADR 0012: the response began (message_start), before any token. Used
   * for time to first event only; it is not the first LLM token.
   */
  | { type: "start" }
  | { type: "text"; text: string }
  /** A tool call has started streaming (its input is not complete yet). */
  | { type: "tool_use_start"; name: string }
  /**
   * A complete tool call. With early tool start (ADR 0012) it arrives when
   * its block is complete, before the end event; `partial` is then the
   * assistant message as far as it is complete, so a round cut off before
   * its end can still put a paired tool call into history.
   */
  | { type: "tool_use"; id: string; name: string; input: unknown; partial?: LlmMessage }
  /**
   * usage: tokens the provider reported for this request, if it reports them.
   * outputTokens and thinkingBlocks (ADR 0012) when known.
   */
  | {
      type: "end";
      stopReason: LlmStopReason;
      message: LlmMessage;
      usage?: LlmUsage;
      outputTokens?: number;
      thinkingBlocks?: number;
    };

export interface LlmProvider {
  readonly name: string;
  readonly model: string | null;
  /** The effort sent in output_config, or null for none (ADR 0012). */
  readonly effort?: string | null;
  /** Streams one round. Throws (or returns) once the signal is aborted. */
  stream(request: LlmRequest): AsyncIterable<LlmEvent>;
}

// ---- TTS ------------------------------------------------------------------

export interface TtsEvents {
  /** Mono audio in the call's format. */
  onAudio(pcm: Uint8Array): void;
  /** All pushed text has been synthesized after finish(). */
  onDone(): void;
  onError(error: Error): void;
}

export interface TtsStream {
  /** Queue one sentence, clause or final remainder for synthesis. */
  push(text: string): void;
  /** No more text will be pushed. */
  finish(): void;
  /** Stop synthesis now. No events fire afterwards. */
  cancel(): void;
}

export interface TtsProvider {
  readonly name: string;
  /** Model or voice, recorded on the call (null for fakes). */
  readonly model?: string | null;
  /** Prepare the connection at call start without synthesizing any text. */
  warmUp?(format: AudioFormat): void;
  /** One stream per agent turn. */
  start(events: TtsEvents, format: AudioFormat): TtsStream;
  close(): Promise<void>;
}

// ---- Bundle ---------------------------------------------------------------

export interface Providers {
  mode: "fake" | "real";
  asr: AsrProvider;
  llm: LlmProvider;
  tts: TtsProvider;
}

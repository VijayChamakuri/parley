// Provider interfaces for the voice pipeline. Each has a deterministic fake
// (the default, $0) and a real implementation behind PARLEY_PROVIDERS=real.

import type { EotTrigger } from "@parley/shared";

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
  onEndOfTurn(event: { speechEndAudioOffsetMs?: number; trigger: EotTrigger }): void;
  onError(error: Error): void;
}

export interface AsrStream {
  /** PCM s16le, 16 kHz mono. */
  write(pcm: Uint8Array): void;
  close(): Promise<void>;
}

export interface AsrProvider {
  readonly name: string;
  start(events: AsrEvents): AsrStream;
}

// ---- LLM ------------------------------------------------------------------

export interface LlmMessage {
  role: "user" | "assistant";
  content: string;
}

/** A tool the LLM may call. inputSchema is JSON Schema for the input object. */
export interface LlmToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface LlmRequest {
  /** Stable instructions. Providers may cache this across turns. */
  system: string;
  /** Per-turn context (for example the current date and time); never cached. */
  systemContext?: string;
  tools?: LlmToolDefinition[];
  messages: LlmMessage[];
  /** Aborting must stop the stream promptly and release the request. */
  signal: AbortSignal;
}

export interface LlmProvider {
  readonly name: string;
  readonly model: string | null;
  /** Yields text deltas. Throws (or returns) once the signal is aborted. */
  stream(request: LlmRequest): AsyncIterable<string>;
}

// ---- TTS ------------------------------------------------------------------

export interface TtsEvents {
  /** PCM s16le, 16 kHz mono. */
  onAudio(pcm: Uint8Array): void;
  /** All pushed text has been synthesized after finish(). */
  onDone(): void;
  onError(error: Error): void;
}

export interface TtsStream {
  /** Queue one complete sentence (or the final remainder) for synthesis. */
  push(text: string): void;
  /** No more text will be pushed. */
  finish(): void;
  /** Stop synthesis now. No events fire afterwards. */
  cancel(): void;
}

export interface TtsProvider {
  readonly name: string;
  /** One stream per agent turn. */
  start(events: TtsEvents): TtsStream;
  close(): Promise<void>;
}

// ---- Bundle ---------------------------------------------------------------

export interface Providers {
  mode: "fake" | "real";
  asr: AsrProvider;
  llm: LlmProvider;
  tts: TtsProvider;
}

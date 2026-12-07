import type { Scenario } from "@parley/shared";
import type { Config } from "../config";
import { AnthropicLlm, type Effort, modelSupportsEffort, type ThinkingMode } from "./anthropic";
import { CartesiaTts } from "./cartesia";
import { type AsrLog, DeepgramAsr } from "./deepgram";
import { DeepgramTts } from "./deepgram-tts";
import {
  BOOKING_DEMO_TRANSCRIPTS,
  bookingDemoScript,
  FakeAsr,
  FakeLlm,
  FakeTts,
  scenarioBookingScript,
} from "./fake";
import { FakeSms } from "./sms/fake";
import { TwilioSms } from "./sms/twilio";
import type { SmsProvider } from "./sms/types";
import type { LlmProvider, Providers, TtsProvider } from "./types";

// Parley's provider router: picks implementations from config.
// PARLEY_PROVIDERS=fake (default) never touches the network.

/** Select the LLM. Anthropic is the only real LLM in M1. */
export function createLlm(config: Config): LlmProvider {
  if (config.PARLEY_PROVIDERS === "real") {
    const model = required(config.ANTHROPIC_MODEL, "ANTHROPIC_MODEL");
    return new AnthropicLlm({
      apiKey: required(config.ANTHROPIC_API_KEY, "ANTHROPIC_API_KEY"),
      model,
      effort: anthropicEffort(config, model),
      maxTokens: config.ANTHROPIC_MAX_TOKENS,
      thinking: anthropicThinking(config, model),
      earlyToolUse: config.EARLY_TOOL_START,
    });
  }
  return new FakeLlm();
}

/**
 * The effort to send (ADR 0012): ANTHROPIC_EFFORT when set; nothing when it is
 * set to an empty value; otherwise low for a model whose documented API
 * accepts output_config.effort, and nothing for any other model.
 */
export function anthropicEffort(config: Config, model: string): Effort | undefined {
  if (config.ANTHROPIC_EFFORT) return config.ANTHROPIC_EFFORT;
  if (config.ANTHROPIC_EFFORT_NONE) return undefined;
  return modelSupportsEffort(model) ? "low" : undefined;
}

/** Lower thinking only on models whose Messages API documents the mode. */
export function anthropicThinking(config: Config, model: string): ThinkingMode {
  if (config.ANTHROPIC_THINKING !== "auto") return config.ANTHROPIC_THINKING;
  if (["xhigh", "max"].includes(config.ANTHROPIC_EFFORT ?? "")) {
    return "adaptive";
  }
  if (/^claude-sonnet-5-5(?:-|$)/.test(model)) return "between_tools";
  if (/^claude-(?:haiku-5-5|sonnet-5|opus-5)(?:-(?:latest|\d{8}))?$/.test(model)) return "disabled";
  return "adaptive";
}

/** A fresh provider bundle for one call. */
export function createProviders(
  config: Config,
  scenario?: Scenario,
  sharedLlm?: LlmProvider,
  log?: AsrLog,
): Providers {
  if (config.PARLEY_PROVIDERS === "real") {
    return {
      mode: "real",
      asr: new DeepgramAsr({
        apiKey: required(config.DEEPGRAM_API_KEY, "DEEPGRAM_API_KEY"),
        model: config.DEEPGRAM_MODEL,
        endOfTurnSilenceMs: config.END_OF_TURN_SILENCE_MS,
        endOfTurnCompleteMs: config.END_OF_TURN_COMPLETE_MS,
        phoneContinuationMs: config.PHONE_CONTINUATION_MS,
        logSegments: config.LOG_ASR_SEGMENTS,
        interimRecovery: config.ASR_INTERIM_RECOVERY,
        log,
      }),
      llm: sharedLlm ?? createLlm(config),
      tts: createTts(config),
    };
  }
  if (scenario) {
    return {
      mode: "fake",
      asr: new FakeAsr({
        transcripts: scenario.caller_turns.map((turn) => turn.text),
        partialEveryMs: 60,
        // Recorded lines can have up to 1.1 s below the fake VAD threshold
        // between words. Allow that gap plus any pause inserted by the simulator.
        endpointingMs:
          1200 + Math.max(...scenario.caller_turns.map((turn) => turn.pause_mid_ms ?? 0)),
        eotCompleteMs: config.END_OF_TURN_COMPLETE_MS,
      }),
      llm: new FakeLlm({ script: scenarioBookingScript, tokenDelayMs: 3 }),
      tts: new FakeTts({ msPerChar: 14, firstChunkDelayMs: 15 }),
    };
  }
  return {
    mode: "fake",
    // Fake mode plays the booking demo: speak, and the fake ASR "hears" a
    // caller booking a haircut; the fake LLM drives the real tools.
    asr: new FakeAsr({
      eotSilenceMs: config.END_OF_TURN_SILENCE_MS,
      eotCompleteMs: config.END_OF_TURN_COMPLETE_MS,
      transcripts: BOOKING_DEMO_TRANSCRIPTS,
    }),
    llm: new FakeLlm({ script: bookingDemoScript }),
    tts: new FakeTts(),
  };
}

/** Real-mode TTS: Deepgram Aura by default (ADR 0007), Cartesia on request. */
export function createTts(config: Config): TtsProvider {
  if (config.TTS_PROVIDER === "cartesia") {
    return new CartesiaTts({
      apiKey: required(config.CARTESIA_API_KEY, "CARTESIA_API_KEY"),
      voiceId: required(config.CARTESIA_VOICE_ID, "CARTESIA_VOICE_ID"),
      model: config.CARTESIA_MODEL,
    });
  }
  return new DeepgramTts({
    apiKey: required(config.DEEPGRAM_API_KEY, "DEEPGRAM_API_KEY"),
    model: config.DEEPGRAM_TTS_MODEL,
    keepWarm: config.TTS_KEEP_WARM,
  });
}

/** SMS is chosen separately from voice providers: real texts need PARLEY_SMS=twilio. */
export function createSms(config: Config): SmsProvider {
  if (config.PARLEY_SMS === "twilio") {
    return new TwilioSms({
      accountSid: required(config.TWILIO_ACCOUNT_SID, "TWILIO_ACCOUNT_SID"),
      authToken: required(config.TWILIO_AUTH_TOKEN, "TWILIO_AUTH_TOKEN"),
      from: required(config.TWILIO_PHONE_NUMBER, "TWILIO_PHONE_NUMBER"),
    });
  }
  return new FakeSms();
}

// loadConfig already guarantees these in real mode; this keeps the types honest.
function required(value: string | undefined, name: string): string {
  if (!value) throw new Error(`Missing required environment variable ${name}`);
  return value;
}

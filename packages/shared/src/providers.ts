import { z } from "zod";

// Provider names from CONTRIBUTING.md section 2. "fake" is the deterministic,
// zero-cost implementation and the default everywhere.

export const PROVIDER_MODES = ["fake", "real"] as const;
export const ASR_PROVIDERS = ["fake", "deepgram", "faster-whisper"] as const;
export const LLM_PROVIDERS = ["fake", "anthropic"] as const;
export const TTS_PROVIDERS = ["fake", "cartesia", "elevenlabs", "piper"] as const;
export const SMS_PROVIDERS = ["fake", "twilio"] as const;
export const CALENDAR_PROVIDERS = ["fake"] as const;

export const providerModeSchema = z.enum(PROVIDER_MODES);
export const asrProviderSchema = z.enum(ASR_PROVIDERS);
export const llmProviderSchema = z.enum(LLM_PROVIDERS);
export const ttsProviderSchema = z.enum(TTS_PROVIDERS);
export const smsProviderSchema = z.enum(SMS_PROVIDERS);
export const calendarProviderSchema = z.enum(CALENDAR_PROVIDERS);

export type ProviderMode = (typeof PROVIDER_MODES)[number];
export type AsrProvider = (typeof ASR_PROVIDERS)[number];
export type LlmProvider = (typeof LLM_PROVIDERS)[number];
export type TtsProvider = (typeof TTS_PROVIDERS)[number];
export type SmsProvider = (typeof SMS_PROVIDERS)[number];
export type CalendarProvider = (typeof CALENDAR_PROVIDERS)[number];

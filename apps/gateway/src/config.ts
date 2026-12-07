import { recordingS3Config } from "@parley/recordings";
import {
  calendarDateSchema,
  calendarTimeSchema,
  DEFAULT_BENCH_CALENDAR_TIME,
  providerModeSchema,
  twilioAccountSidSchema,
} from "@parley/shared";
import { z } from "zod";
import { DEFAULT_PHONE_CONTINUATION_MS } from "./providers/end-of-turn";

/** Variables that must be set when PARLEY_PROVIDERS=real. Fake mode needs none. */
/** Variables that must be set when PARLEY_SMS=twilio. */
export const TWILIO_VARS = [
  "TWILIO_ACCOUNT_SID",
  "TWILIO_AUTH_TOKEN",
  "TWILIO_PHONE_NUMBER",
] as const;

/** Variables PARLEY_PROVIDERS=real always needs. Deepgram serves both ASR and the default TTS. */
export const REAL_PROVIDER_VARS = [
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_MODEL",
  "DEEPGRAM_API_KEY",
] as const;

/** Extra variables for real mode with TTS_PROVIDER=cartesia. */
export const CARTESIA_VARS = ["CARTESIA_API_KEY", "CARTESIA_VOICE_ID"] as const;

/** Default Aura 2 English voice, from Deepgram's TTS docs. */
export const DEFAULT_DEEPGRAM_TTS_MODEL = "aura-2-thalia-en";

const configSchema = z
  .object({
    PARLEY_ENV: z.enum(["development", "test", "production"]).default("development"),
    /**
     * The app role (parley_app), which row-level security applies to
     * (ADR 0010). Migrations and operator CLIs use DATABASE_URL instead.
     */
    DATABASE_URL_APP: z
      .string({ error: "is required" })
      .min(1, { error: "is required" })
      .refine((v) => /^postgres(ql)?:\/\//.test(v), { error: "must be a postgres:// URL" }),
    GATEWAY_HOST: z.string().min(1).default("127.0.0.1"),
    GATEWAY_PORT: z.coerce.number().int().min(1).max(65535).default(8788),
    WEB_PORT: z.coerce.number().int().min(1).max(65535).default(3100),
    PARLEY_PROVIDERS: providerModeSchema.default("fake"),
    /** End the caller's turn after this much silence following a final ASR segment; 0 disables. */
    END_OF_TURN_SILENCE_MS: z.coerce.number().int().min(0).max(5000).default(500),
    /** Caller words needed (in one partial, final or end of turn) to interrupt the agent. */
    BARGE_IN_MIN_WORDS: z.coerce.number().int().min(1).max(10).default(2),
    /** How far before the first confirmed word a SpeechStarted onset may be and still count. */
    BARGE_IN_ONSET_WINDOW_MS: z.coerce.number().int().min(0).max(5000).default(1500),
    /** Speak one "one moment" line if a tool round has run this long with no agent audio; 0 disables. */
    TOOL_FILLER_MS: z.coerce.number().int().min(0).max(10000).default(700),
    /**
     * Speak templated answers for unambiguous availability results and for a
     * confirmed booking with its text sent, skipping the second model round
     * (ADR 0008). false restores the previous behavior exactly.
     */
    TEMPLATED_AVAILABILITY: z.stringbool().default(true),
    /**
     * Log every Deepgram Results message with its words and timings
     * (ADR 0009). Logs caller words: local diagnosis only.
     */
    LOG_ASR_SEGMENTS: z.stringbool().default(false),
    /**
     * Put back words that Deepgram showed in an interim result but left out
     * of the next final, between the previous final and the new one (ADR 0009
     * amendment). At most 3 words; only words the interim actually had.
     */
    ASR_INTERIM_RECOVERY: z.stringbool().default(true),
    /**
     * Marks a local benchmark gateway. Required for PARLEY_CALENDAR_DATE and
     * for simulator calls that pin a calendar date, so a production gateway
     * never runs on a fake date.
     */
    PARLEY_BENCH: z.stringbool().default(false),
    /**
     * Pinned date and time that tools and the system context see.
     * Latency timestamps stay on the real clock.
     */
    PARLEY_CALENDAR_DATE: calendarDateSchema.optional(),
    PARLEY_CALENDAR_TIME: calendarTimeSchema.default(DEFAULT_BENCH_CALENDAR_TIME),
    // ---- Latency round 3 (ADR 0012). Each off value restores the M6 behavior. ----
    /** Start each tool when its tool_use block is complete, not at message stop. */
    EARLY_TOOL_START: z.stringbool().default(true),
    /** Start the model request at a complete-sounding final, before the end of turn. */
    SPECULATIVE_LLM: z.stringbool().default(true),
    /** Continuation window for a trailing phone-number fragment. */
    PHONE_CONTINUATION_MS: z.coerce
      .number()
      .int()
      .min(0)
      .max(10_000)
      .default(DEFAULT_PHONE_CONTINUATION_MS),
    /**
     * Silence after a final that ends in sentence punctuation and does not sound
     * unfinished; 0 uses END_OF_TURN_SILENCE_MS for every line (the M6 behavior).
     */
    END_OF_TURN_COMPLETE_MS: z.coerce.number().int().min(0).max(5000).default(250),
    /** How long to look for an availability tool start before streaming reply text. */
    TEMPLATE_HOLD_MS: z.coerce.number().int().min(0).max(5000).default(300),
    /** Reconnect the TTS socket as soon as it closes, so the next turn finds it open. */
    TTS_KEEP_WARM: z.stringbool().default(true),
    /** Release the first clause at a semicolon, colon or dash too, not only a comma. */
    EARLY_CLAUSE: z.stringbool().default(true),
    /**
     * Skip the filler once the tool result is back, and only add the post-filler
     * gap while the filler is still playing.
     */
    FILLER_TIMING: z.stringbool().default(true),
    /** Output token cap per model request, thinking included (M6 used 4096). */
    ANTHROPIC_MAX_TOKENS: z.coerce.number().int().min(256).max(64_000).default(1024),
    /**
     * adaptive sends no thinking setting (the model's default, the M6
     * behavior); disabled and between_tools turn thinking off where the
     * model allows it, at effort high or below.
     */
    ANTHROPIC_THINKING: z.enum(["auto", "adaptive", "disabled", "between_tools"]).default("auto"),

    // ---- M6 pilot hardening (ADR 0011) ----
    /** Concurrent calls this gateway takes; phone calls past it go to voicemail. */
    MAX_CONCURRENT_CALLS: z.coerce.number().int().min(1).max(10_000).default(20),
    /** On SIGTERM/SIGINT, how long active calls may run before the goodbye line. */
    DRAIN_TIMEOUT_MS: z.coerce.number().int().min(0).max(600_000).default(30_000),
    /** Longest voicemail the caller can leave. */
    VOICEMAIL_MAX_SECONDS: z.coerce.number().int().min(5).max(600).default(120),
    /** A model round with no first event within this long counts as failed. */
    LLM_TIMEOUT_MS: z.coerce.number().int().min(500).max(120_000).default(10_000),
    /** Run the retention purge once a day in-process (advisory-locked). */
    RETENTION_SCHEDULE: z.stringbool().default(false),
    /** fake (default) records transfers only; twilio redirects the live call (paid account). */
    PARLEY_TELEPHONY: z.enum(["fake", "twilio"]).default("fake"),
    /**
     * Shared with the web app: signs the short-lived token that ties a /talk
     * browser session to the signed-in user's tenant. At least 32 characters.
     */
    TALK_TOKEN_SECRET: z.string().min(32).optional(),
    /** Export OpenTelemetry spans and metrics over OTLP/HTTP. */
    OTEL_ENABLED: z.stringbool().default(false),
    OTEL_EXPORTER_OTLP_ENDPOINT: z.url().default("http://127.0.0.1:14318"),
    OTEL_SERVICE_NAME: z.string().min(1).default("parley-gateway"),
    /** fake (default) records texts in sms_messages only; twilio sends real, paid texts. */
    PARLEY_SMS: z.enum(["fake", "twilio"]).default("fake"),
    PUBLIC_BASE_URL: z.string().optional(),
    MAX_CALL_SECONDS: z.coerce.number().int().min(1).max(3600).default(300),
    PARLEY_RECORDINGS: z.enum(["local", "s3"]).default("local"),
    RECORDINGS_DIR: z.string().default("./data/recordings"),
    S3_ENDPOINT: z.string().optional(),
    S3_BUCKET: z.string().optional(),
    S3_REGION: z.string().optional(),
    S3_ACCESS_KEY_ID: z.string().optional(),
    S3_SECRET_ACCESS_KEY: z.string().optional(),
    TWILIO_STREAM_TOKEN_SECRET: z.string().optional(),
    TWILIO_ACCOUNT_SID: z.string().optional(),
    TWILIO_AUTH_TOKEN: z.string().optional(),
    TWILIO_PHONE_NUMBER: z.string().optional(),
    LOG_LEVEL: z
      .enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"])
      .default("info"),

    // Real providers (M1). Only read when PARLEY_PROVIDERS=real.
    ANTHROPIC_API_KEY: z.string().optional(),
    ANTHROPIC_MODEL: z.string().optional(),
    /** Optional output_config.effort; "low" keeps voice replies fast on models that support it. */
    ANTHROPIC_EFFORT: z.enum(["low", "medium", "high", "xhigh", "max"]).optional(),
    DEEPGRAM_API_KEY: z.string().optional(),
    DEEPGRAM_MODEL: z.string().min(1).default("nova-3"),
    /** Real-mode voice: deepgram (Aura, default; ADR 0007) or cartesia. */
    TTS_PROVIDER: z.enum(["deepgram", "cartesia"]).default("deepgram"),
    DEEPGRAM_TTS_MODEL: z.string().min(1).default(DEFAULT_DEEPGRAM_TTS_MODEL),
    CARTESIA_API_KEY: z.string().optional(),
    CARTESIA_VOICE_ID: z.string().optional(),
    CARTESIA_MODEL: z.string().min(1).default("sonic-3"),
  })
  .superRefine((cfg, ctx) => {
    const requireAll = (names: readonly (keyof typeof cfg)[], why: string) => {
      for (const name of names) {
        if (!cfg[name]) ctx.addIssue({ code: "custom", path: [name], message: why });
      }
    };
    if (cfg.PARLEY_PROVIDERS === "real") {
      requireAll(REAL_PROVIDER_VARS, "is required when PARLEY_PROVIDERS=real");
      if (cfg.TTS_PROVIDER === "cartesia") {
        requireAll(
          CARTESIA_VARS,
          "is required when PARLEY_PROVIDERS=real and TTS_PROVIDER=cartesia",
        );
      }
    }
    if (cfg.PARLEY_RECORDINGS === "s3") {
      const s3 = recordingS3Config(cfg);
      if (!s3.success) {
        for (const issue of s3.error.issues) {
          ctx.addIssue({
            code: "custom",
            path: issue.path,
            message: "requires a valid value for S3 recording storage",
          });
        }
      }
    }
    if (cfg.PARLEY_SMS === "twilio") {
      requireAll(TWILIO_VARS, "is required when PARLEY_SMS=twilio");
    }
    if (
      (cfg.ANTHROPIC_THINKING === "disabled" || cfg.ANTHROPIC_THINKING === "between_tools") &&
      (cfg.ANTHROPIC_EFFORT === "xhigh" || cfg.ANTHROPIC_EFFORT === "max")
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["ANTHROPIC_THINKING"],
        message: "turns thinking off only at ANTHROPIC_EFFORT high or below",
      });
    }
    if (cfg.PARLEY_TELEPHONY === "twilio") {
      requireAll(
        [
          "TWILIO_ACCOUNT_SID",
          "TWILIO_AUTH_TOKEN",
          "PUBLIC_BASE_URL",
          "TWILIO_STREAM_TOKEN_SECRET",
        ],
        "is required when PARLEY_TELEPHONY=twilio",
      );
    }
    if (cfg.PARLEY_CALENDAR_DATE && !cfg.PARLEY_BENCH) {
      ctx.addIssue({
        code: "custom",
        path: ["PARLEY_CALENDAR_DATE"],
        message: "is only allowed when PARLEY_BENCH=true",
      });
    }
  });

export type Config = z.infer<typeof configSchema> & {
  /** ANTHROPIC_EFFORT was set to an empty value: send no effort at all (ADR 0012). */
  ANTHROPIC_EFFORT_NONE: boolean;
};

export class ConfigError extends Error {
  override name = "ConfigError";
}

/**
 * Parse gateway config from env. Throws ConfigError naming each bad variable.
 * Messages never include the values, so secrets cannot leak into logs.
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  // Treat empty strings like unset, matching how .env.example leaves blanks.
  const cleaned = Object.fromEntries(Object.entries(env).filter(([, v]) => v !== ""));
  const result = configSchema.safeParse(cleaned);
  if (result.success) {
    return { ...result.data, ANTHROPIC_EFFORT_NONE: env.ANTHROPIC_EFFORT === "" };
  }

  const problems = result.error.issues.map((issue) => {
    const name = issue.path.join(".");
    if (cleaned[name] === undefined) {
      const why = issue.code === "custom" ? ` (${issue.message})` : "";
      return `Missing required environment variable ${name}${why}`;
    }
    return `Invalid environment variable ${name}: ${issue.message}`;
  });
  throw new ConfigError(`Gateway config error:\n  ${problems.join("\n  ")}`);
}

const publicBaseUrl = z
  .url({ protocol: /^https$/ })
  .refine((value) => {
    const url = URL.parse(value);
    return url !== null && url.href === `${url.origin}/`;
  })
  .transform((value) => new URL(value).origin);

const twilioConnectionSchema = z.object({
  PUBLIC_BASE_URL: publicBaseUrl,
  TWILIO_AUTH_TOKEN: z.string().min(1),
});

const mediaConfigSchema = z.object({
  TWILIO_STREAM_TOKEN_SECRET: z.string().min(32),
});
const phoneConfigSchema = twilioConnectionSchema.extend(mediaConfigSchema.shape);

const linkConfigSchema = twilioConnectionSchema.extend({
  TWILIO_ACCOUNT_SID: twilioAccountSidSchema,
  TWILIO_PHONE_NUMBER: z.string().regex(/^\+[1-9]\d{7,14}$/),
});

export type PhoneConfig = z.infer<typeof phoneConfigSchema>;
export type LinkConfig = z.infer<typeof linkConfigSchema>;

/** The local gateway can start without a phone line. Validate it on first use. */
export function parsePhoneConfig(env: unknown) {
  return phoneConfigSchema.safeParse(env);
}

export function parseMediaConfig(env: unknown) {
  return mediaConfigSchema.safeParse(env);
}

export function parseLinkConfig(env: unknown) {
  return linkConfigSchema.safeParse(env);
}

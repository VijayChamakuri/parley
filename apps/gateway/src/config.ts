import { providerModeSchema } from "@parley/shared";
import { z } from "zod";

/** Variables that must be set when PARLEY_PROVIDERS=real. Fake mode needs none. */
/** Variables that must be set when PARLEY_SMS=twilio. */
export const TWILIO_VARS = [
  "TWILIO_ACCOUNT_SID",
  "TWILIO_AUTH_TOKEN",
  "TWILIO_PHONE_NUMBER",
] as const;

export const REAL_PROVIDER_VARS = [
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_MODEL",
  "DEEPGRAM_API_KEY",
  "CARTESIA_API_KEY",
  "CARTESIA_VOICE_ID",
] as const;

const configSchema = z
  .object({
    PARLEY_ENV: z.enum(["development", "test", "production"]).default("development"),
    DATABASE_URL: z
      .string({ error: "is required" })
      .min(1, { error: "is required" })
      .refine((v) => /^postgres(ql)?:\/\//.test(v), { error: "must be a postgres:// URL" }),
    GATEWAY_HOST: z.string().min(1).default("127.0.0.1"),
    GATEWAY_PORT: z.coerce.number().int().min(1).max(65535).default(8787),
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
    /** fake (default) records texts in sms_messages only; twilio sends real, paid texts. */
    PARLEY_SMS: z.enum(["fake", "twilio"]).default("fake"),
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
    }
    if (cfg.PARLEY_SMS === "twilio") {
      requireAll(TWILIO_VARS, "is required when PARLEY_SMS=twilio");
    }
  });

export type Config = z.infer<typeof configSchema>;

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
  if (result.success) return result.data;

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

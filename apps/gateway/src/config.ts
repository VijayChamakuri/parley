import { providerModeSchema } from "@parley/shared";
import { z } from "zod";

const configSchema = z.object({
  PARLEY_ENV: z.enum(["development", "test", "production"]).default("development"),
  DATABASE_URL: z
    .string({ error: "is required" })
    .min(1, { error: "is required" })
    .refine((v) => /^postgres(ql)?:\/\//.test(v), { error: "must be a postgres:// URL" }),
  GATEWAY_HOST: z.string().min(1).default("127.0.0.1"),
  GATEWAY_PORT: z.coerce.number().int().min(1).max(65535).default(8787),
  WEB_PORT: z.coerce.number().int().min(1).max(65535).default(3100),
  PARLEY_PROVIDERS: providerModeSchema.default("fake"),
  LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"]).default("info"),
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
    const missing = issue.code === "invalid_type" && cleaned[name] === undefined;
    return missing
      ? `Missing required environment variable ${name}`
      : `Invalid environment variable ${name}: ${issue.message}`;
  });
  throw new ConfigError(`Gateway config error:\n  ${problems.join("\n  ")}`);
}

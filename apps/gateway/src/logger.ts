import { redactPii } from "@parley/shared";
import pino, { type Logger } from "pino";

const SENSITIVE_KEY =
  /(api[-_]?key|access[-_]?key[-_]?id|twilio[-_]?signature|token|secret|password|passwd|authorization|cookie|auth[-_]?sid|credential)/i;
const CENSOR = "[REDACTED]";

const VALUE_PATTERNS: [RegExp, string][] = [
  // user:password@ in connection strings
  [/(\b[a-z][a-z0-9+.-]*:\/\/[^:/\s@]+:)[^@\s]+@/gi, `$1${CENSOR}@`],
  // Authorization header values
  [/\b(Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=-]+/g, `$1 ${CENSOR}`],
  // Common API key shapes (sk-..., long hex or base64ish blobs)
  [/\bsk-[A-Za-z0-9_-]{8,}/g, CENSOR],
  [/\b[A-Za-z0-9_-]{40,}\b/g, CENSOR],
];

/** Secrets first, then PII (cards, SSNs, emails, phones keeping the last 4; ADR 0010). */
export function redactString(value: string): string {
  let out = value;
  for (const [pattern, replacement] of VALUE_PATTERNS) out = out.replace(pattern, replacement);
  return redactPii(out);
}

/** Deep copy with sensitive keys censored and token-like strings masked. */
export function redact(value: unknown, depth = 0): unknown {
  if (depth > 8) return "[Truncated]";
  if (typeof value === "string") return redactString(value);
  if (Array.isArray(value)) return value.map((v) => redact(v, depth + 1));
  if (value && typeof value === "object" && !(value instanceof Error)) {
    const out: Record<string, unknown> = {};
    for (const [key, v] of Object.entries(value)) {
      out[key] = SENSITIVE_KEY.test(key) ? CENSOR : redact(v, depth + 1);
    }
    return out;
  }
  return value;
}

export function createLogger(level: string, destination?: pino.DestinationStream): Logger {
  return pino(
    {
      level,
      formatters: {
        log: (obj) => redact(obj) as Record<string, unknown>,
      },
      hooks: {
        logMethod(args, method) {
          method.apply(
            this,
            args.map((a) => (typeof a === "string" ? redactString(a) : a)) as typeof args,
          );
        },
      },
    },
    destination,
  );
}

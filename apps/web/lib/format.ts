// Display helpers for the dashboard. Pure, so they are unit-tested.

export type Tone = "neutral" | "good" | "warn" | "bad";

/** "Sat, Dec 5, 10:00 AM" in the business's time zone. */
export function formatDateTime(date: Date, timeZone: string): string {
  return new Intl.DateTimeFormat("en-US", {
    timeZone,
    weekday: "short",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  }).format(date);
}

/** "10:00 AM" in the business's time zone. */
export function formatTime(date: Date, timeZone: string): string {
  return new Intl.DateTimeFormat("en-US", { timeZone, hour: "numeric", minute: "2-digit" }).format(
    date,
  );
}

/** "2m 30s", "45s", or a dash when unknown. */
export function formatDuration(ms: number | null): string {
  if (ms === null || ms < 0) return "—";
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  return s % 60 === 0 ? `${m}m` : `${m}m ${s % 60}s`;
}

/** "420 ms", or a dash when unknown. */
export function formatMs(ms: number | null): string {
  return ms === null ? "—" : `${ms} ms`;
}

/** Outcome label; a call without an outcome is still running or ended before M2. */
export function outcomeDisplay(
  outcome: "booked" | "no_booking" | "abandoned" | "error" | "transferred" | "voicemail" | null,
  status: "in_progress" | "completed" | "failed",
): { label: string; tone: Tone } {
  switch (outcome) {
    case "transferred":
      return { label: "Transferred", tone: "good" };
    case "voicemail":
      return { label: "Voicemail", tone: "warn" };
    case "booked":
      return { label: "Booked", tone: "good" };
    case "no_booking":
      return { label: "No booking", tone: "neutral" };
    case "abandoned":
      return { label: "Abandoned", tone: "warn" };
    case "error":
      return { label: "Error", tone: "bad" };
    default:
      return status === "in_progress"
        ? { label: "In progress", tone: "neutral" }
        : { label: "Not recorded", tone: "neutral" };
  }
}

const END_REASONS: Record<string, string> = {
  completed: "completed",
  barge_in: "interrupted",
  superseded: "replaced by a newer answer",
  provider_error: "provider error",
  call_ended: "call ended",
};

/** Label for an agent turn's end reason, or null when it completed normally. */
export function endReasonNote(
  endReason: string | null,
  bargeInSource: string | null,
): string | null {
  if (!endReason || endReason === "completed") return null;
  const label = END_REASONS[endReason] ?? endReason;
  return bargeInSource ? `${label} (by ${bargeInSource.replaceAll("_", " ")})` : label;
}

export const TONE_CLASSES: Record<Tone, string> = {
  neutral: "bg-zinc-100 text-zinc-700 dark:bg-zinc-800 dark:text-zinc-300",
  good: "bg-emerald-100 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-300",
  warn: "bg-amber-100 text-amber-800 dark:bg-amber-950 dark:text-amber-300",
  bad: "bg-red-100 text-red-800 dark:bg-red-950 dark:text-red-300",
};

const VOICEMAIL_REASONS: Record<string, string> = {
  requested: "the caller asked to leave a message",
  no_transfer_number: "the caller asked for a person and no transfer number is set",
  over_capacity: "all lines were busy",
  draining: "the gateway was shutting down",
  failure: "a voice provider failed",
};

/** Why a call became a voicemail, in words (M6). */
export function voicemailReasonText(reason: string | null): string | null {
  return reason ? (VOICEMAIL_REASONS[reason] ?? reason) : null;
}

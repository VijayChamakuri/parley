import { z } from "zod";

// Which tool-backed times the agent actually offered (ADR 0009). The scorer
// used to judge "offered an alternative" from wording alone; this records the
// structured fact: a time the agent spoke that came from a check_availability
// result in the same turn, other than the time the caller asked for.

const availabilitySchema = z.object({
  ok: z.literal(true),
  date: z.string(),
  requested_start: z.string().optional(),
  alternate_starts: z.array(z.string()).optional(),
  free_starts: z.array(z.string()).optional(),
  next_open_starts: z.array(z.string()).optional(),
});

const WORD_HOURS: Record<string, number> = {
  one: 1,
  two: 2,
  three: 3,
  four: 4,
  five: 5,
  six: 6,
  seven: 7,
  eight: 8,
  nine: 9,
  ten: 10,
  eleven: 11,
  twelve: 12,
};

const pad = (n: number) => String(n).padStart(2, "0");

function toClock(hour12: number, minute: number, meridiem: string): string {
  const pm = meridiem.toLowerCase().startsWith("p");
  const hour = (hour12 % 12) + (pm ? 12 : 0);
  return `${pad(hour)}:${pad(minute)}`;
}

/**
 * Clock times ("HH:MM") spoken in text: "9:30 AM", "10 a.m.", "ten AM",
 * "noon"; a bare "9:30" yields both 09:30 and 21:30.
 */
export function spokenStarts(text: string): string[] {
  const found: string[] = [];
  const pattern =
    /\b(?:(\d{1,2})(?::([0-5]\d))?|(one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve))\s*([ap])\.?\s?m\b\.?|\bnoon\b/gi;
  for (const m of text.matchAll(pattern)) {
    if (m[0].toLowerCase() === "noon") {
      found.push("12:00");
      continue;
    }
    const hour = m[1] ? Number(m[1]) : (WORD_HOURS[(m[3] ?? "").toLowerCase()] ?? 0);
    if (hour < 1 || hour > 12) continue;
    found.push(toClock(hour, Number(m[2] ?? 0), m[4] ?? "a"));
  }
  // "9:30" without AM or PM: both readings; matching tool times picks one.
  for (const m of text.matchAll(/\b(\d{1,2}):([0-5]\d)\b(?!\s*[ap]\.?\s?m\b)/gi)) {
    const hour = Number(m[1]);
    if (hour < 1 || hour > 12) continue;
    found.push(toClock(hour, Number(m[2]), "a"), toClock(hour, Number(m[2]), "p"));
  }
  return found;
}

/**
 * Times in `text` that a check_availability result of this turn offered:
 * alternatives or free starts on the requested date (not the requested time
 * itself), or any start on the next open date. Sorted and unique.
 */
export function offeredStarts(text: string, availabilityResults: string[]): string[] {
  const candidates = new Set<string>();
  for (const content of availabilityResults) {
    let parsed: z.infer<typeof availabilitySchema> | undefined;
    try {
      parsed = availabilitySchema.safeParse(JSON.parse(content)).data;
    } catch {
      parsed = undefined;
    }
    if (!parsed) continue;
    for (const start of [...(parsed.alternate_starts ?? []), ...(parsed.free_starts ?? [])]) {
      if (start !== parsed.requested_start) candidates.add(start);
    }
    for (const start of parsed.next_open_starts ?? []) candidates.add(start);
  }
  return [...new Set(spokenStarts(text).filter((t) => candidates.has(t)))].toSorted();
}

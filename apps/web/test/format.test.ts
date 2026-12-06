import { describe, expect, it } from "vitest";
import {
  endReasonNote,
  formatDateTime,
  formatDuration,
  formatMs,
  formatTime,
  outcomeDisplay,
  voicemailReasonText,
} from "../lib/format";

const TZ = "America/Indiana/Indianapolis";

describe("dashboard formatting", () => {
  it("shows times in the business's time zone", () => {
    const t = new Date("2026-12-12T15:00:00Z"); // 10:00 AM in Indianapolis (EST)
    expect(formatDateTime(t, TZ)).toBe("Sat, Dec 12, 10:00 AM");
    expect(formatTime(t, TZ)).toBe("10:00 AM");
    expect(formatTime(new Date("2026-07-11T14:00:00Z"), TZ)).toBe("10:00 AM"); // EDT
  });

  it("formats durations and milliseconds", () => {
    expect(formatDuration(null)).toBe("—");
    expect(formatDuration(20_000)).toBe("20s");
    expect(formatDuration(150_000)).toBe("2m 30s");
    expect(formatDuration(120_000)).toBe("2m");
    expect(formatMs(null)).toBe("—");
    expect(formatMs(420)).toBe("420 ms");
  });

  it("labels outcomes, including calls without one", () => {
    expect(outcomeDisplay("booked", "completed")).toEqual({ label: "Booked", tone: "good" });
    expect(outcomeDisplay("error", "failed")).toEqual({ label: "Error", tone: "bad" });
    expect(outcomeDisplay("voicemail", "completed")).toEqual({ label: "Voicemail", tone: "warn" });
    expect(outcomeDisplay("transferred", "completed")).toEqual({
      label: "Transferred",
      tone: "good",
    });
    expect(voicemailReasonText("over_capacity")).toBe("all lines were busy");
    expect(voicemailReasonText(null)).toBeNull();
    expect(outcomeDisplay("abandoned", "completed").label).toBe("Abandoned");
    expect(outcomeDisplay("no_booking", "completed").label).toBe("No booking");
    expect(outcomeDisplay(null, "in_progress").label).toBe("In progress");
    expect(outcomeDisplay(null, "completed").label).toBe("Not recorded");
  });

  it("notes only non-completed end reasons", () => {
    expect(endReasonNote("completed", null)).toBeNull();
    expect(endReasonNote(null, null)).toBeNull();
    expect(endReasonNote("barge_in", "end_of_turn")).toBe("interrupted (by end of turn)");
    expect(endReasonNote("superseded", null)).toBe("replaced by a newer answer");
  });
});

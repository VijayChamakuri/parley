import { DEMO_TENANT_ID } from "@parley/db";
import {
  calendarDateSchema,
  DEFAULT_BENCH_CALENDAR_DATE,
  DEFAULT_BENCH_CALENDAR_TIME,
  DEMO_BUSINESS_CONFIG,
  DEMO_TIME_ZONE,
  localDate,
  localTime,
} from "@parley/shared";
import { afterEach, describe, expect, it } from "vitest";
import { pinnedCalendarClock, runCalendarDate } from "../src/bench/calendar";
import { benchStreamSecret } from "../src/bench/stream-secret";
import { CallSession } from "../src/call-session";
import { loadConfig } from "../src/config";
import { createLogger } from "../src/logger";
import { FakeAsr, FakeLlm, type FakeLlmOptions, FakeTts } from "../src/providers/fake";
import { FakeSms } from "../src/providers/sms/fake";
import type { LlmMessage } from "../src/providers/types";
import { demoTenant, MemoryBookingStore } from "../src/tools/booking-store";
import { MemoryTurnStore } from "../src/turn-store";
import { callerTurn, FakeTransport, waitFor } from "./voice-helpers";

// ADR 0009 amendment: PARLEY_CALENDAR_DATE pins the date that tools and the
// system context see; latency timestamps stay on the real clock.

const PINNED = "2030-06-12"; // a Wednesday, far enough ahead to differ from the real date

let open: CallSession | undefined;
afterEach(async () => {
  await open?.end();
  open = undefined;
});

/** Books the day before the pinned date and the day after, then answers. */
const script: FakeLlmOptions["script"] = (_request, call) =>
  call === 0
    ? {
        toolCalls: [
          { name: "book_appointment", input: booking("2030-06-11T10:00") },
          { name: "book_appointment", input: booking("2030-06-12T11:00") },
          { name: "book_appointment", input: booking("2030-06-13T10:00") },
        ],
      }
    : { text: "All set." };

function booking(start: string) {
  return { service: "haircut", start, customer_name: "Ana", customer_phone: "3175550100" };
}

function toolResults(messages: LlmMessage[]): string[] {
  return messages.flatMap((m) =>
    Array.isArray(m.content)
      ? m.content.flatMap((b) => (b.type === "tool_result" ? [String(b.content)] : []))
      : [],
  );
}

async function call(calendarDate?: string, realStart = Date.now()) {
  const clockStartedAt = Date.now();
  const transport = new FakeTransport();
  const llm = new FakeLlm({ firstTokenDelayMs: 5, tokenDelayMs: 1, script });
  const store = new MemoryTurnStore();
  const session = new CallSession({
    tenantId: DEMO_TENANT_ID,
    providers: { mode: "fake", asr: new FakeAsr(), llm, tts: new FakeTts({ msPerChar: 2 }) },
    store,
    transport,
    log: createLogger("silent"),
    playbackTailMs: 0,
    tools: {
      bookings: new MemoryBookingStore([demoTenant(DEMO_TENANT_ID, DEMO_BUSINESS_CONFIG)]),
      sms: new FakeSms(),
    },
    calendarNow: calendarDate
      ? pinnedCalendarClock(calendarDate, DEFAULT_BENCH_CALENDAR_TIME, realStart)
      : undefined,
    now: () => realStart + Date.now() - clockStartedAt,
  });
  const before = Date.now();
  await session.start();
  open = session;
  callerTurn(session);
  await waitFor(() => transport.timings().some((m) => m.endReason === "completed"));
  await session.idle();
  const after = Date.now();
  await session.end();
  open = undefined;
  return { llm, store, transport, before, after };
}

describe("pinned calendar date (PARLEY_CALENDAR_DATE)", () => {
  it("starts the pinned tenant clock at 10 AM even when the gateway starts at 8 PM", () => {
    const realStart = Date.parse("2026-12-07T01:00:00Z");
    const clock = pinnedCalendarClock("2026-12-09", DEFAULT_BENCH_CALENDAR_TIME, realStart);
    const localStart = clock(DEMO_TIME_ZONE, realStart);
    expect(localDate(localStart, DEMO_TIME_ZONE)).toBe("2026-12-09");
    expect(localTime(localStart, DEMO_TIME_ZONE)).toBe("10:00");
    expect(localTime(clock(DEMO_TIME_ZONE, realStart + 61_000), DEMO_TIME_ZONE)).toBe("10:01");
    expect(localDate(clock(DEMO_TIME_ZONE, realStart + 15 * 60 * 60_000), DEMO_TIME_ZONE)).toBe(
      "2026-12-10",
    );
  });

  it("gives the system context and the tools the pinned date", async () => {
    const { llm } = await call(PINNED, Date.parse("2026-12-07T01:00:00Z"));
    expect(llm.requests[0]?.systemContext).toContain(`Wednesday, ${PINNED} (today), 10 AM`);
    const [yesterday, today, tomorrow] = toolResults(llm.requests[1]?.messages ?? []);
    // The day before the pinned date is in the past for the tools; the next day is not.
    expect(yesterday).toContain("in_the_past");
    expect(today).toContain('"ok":true');
    expect(tomorrow).toContain('"ok":true');
  });

  it("without a pinned date, the same request books both days", async () => {
    const { llm } = await call();
    expect(llm.requests[0]?.systemContext).not.toContain(PINNED);
    const results = toolResults(llm.requests[1]?.messages ?? []);
    expect(results.every((r) => r.includes('"ok":true'))).toBe(true);
  });

  it("leaves every latency timestamp on the real clock", async () => {
    const { store, before, after } = await call(PINNED);
    const agent = store.turns.find((t) => t.role === "agent" && t.idx === 1);
    const stamps = [
      agent?.timings?.t_speech_end,
      agent?.timings?.t_llm_first_token,
      agent?.timings?.t_tts_first_byte,
      agent?.timings?.t_playback_start,
      agent?.latencyDetails?.t_end_of_turn,
      agent?.latencyDetails?.t_llm_request,
      agent?.tToolStart,
      agent?.tToolEnd,
    ];
    expect(stamps.every((t) => typeof t === "number")).toBe(true);
    for (const t of stamps as number[]) {
      expect(t).toBeGreaterThanOrEqual(before - 5000);
      expect(t).toBeLessThanOrEqual(after);
    }
  });
});

describe("empty env values count as unset (PARLEY_CALENDAR_DATE=, TWILIO_STREAM_TOKEN_SECRET=)", () => {
  it("rejects malformed dates without throwing", () => {
    for (const value of ["", "2026-13-45", "9999-99-99", "tomorrow"]) {
      expect(calendarDateSchema.safeParse(value).success).toBe(false);
    }
  });

  it("pnpm bench pins the default date when PARLEY_CALENDAR_DATE is empty", () => {
    expect(runCalendarDate(undefined, { PARLEY_CALENDAR_DATE: "" })).toBe(
      DEFAULT_BENCH_CALENDAR_DATE,
    );
    expect(runCalendarDate("", {})).toBe(DEFAULT_BENCH_CALENDAR_DATE);
    expect(runCalendarDate(undefined, { PARLEY_CALENDAR_DATE: "2030-06-12" })).toBe("2030-06-12");
  });

  it("pnpm bench makes a random stream secret when TWILIO_STREAM_TOKEN_SECRET is empty", () => {
    const secret = benchStreamSecret({ TWILIO_STREAM_TOKEN_SECRET: "" });
    expect(secret).toMatch(/^[0-9a-f]{64}$/);
    expect(benchStreamSecret({ TWILIO_STREAM_TOKEN_SECRET: "x".repeat(40) })).toBe("x".repeat(40));
  });

  it("the gateway config treats both as unset", () => {
    const config = loadConfig({
      DATABASE_URL_APP: "postgres://fixture@localhost:5433/parley",
      PARLEY_CALENDAR_DATE: "",
      TWILIO_STREAM_TOKEN_SECRET: "",
    });
    expect(config.PARLEY_CALENDAR_DATE).toBeUndefined();
    expect(config.PARLEY_CALENDAR_TIME).toBe("10:00");
    expect(config.TWILIO_STREAM_TOKEN_SECRET).toBeUndefined();
  });
});

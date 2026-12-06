import { createDb, createSql, DEMO_TENANT_ID, runMigrations, type Sql, seed } from "@parley/db";
import { createTempDatabase } from "@parley/db/testing";
import { DEMO_BUSINESS_CONFIG } from "@parley/shared";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { CallSession, MAX_TOOL_ROUNDS } from "../src/call-session";
import { createLogger } from "../src/logger";
import { TOOL_FILLER_LINE } from "../src/prompt";
import {
  BOOKING_DEMO_TRANSCRIPTS,
  bookingDemoScript,
  FakeAsr,
  FakeLlm,
  type FakeLlmOptions,
  FakeTts,
  sleep,
} from "../src/providers/fake";
import { FakeSms } from "../src/providers/sms/fake";
import {
  type BookingStore,
  demoTenant,
  MemoryBookingStore,
  PgBookingStore,
} from "../src/tools/booking-store";
import { MemoryTurnStore, PgTurnStore, type TurnStore } from "../src/turn-store";
import { callerTurn, FakeTransport, silence, speak, waitFor } from "./voice-helpers";

const LOG = createLogger("silent");

interface Setup {
  session: CallSession;
  transport: FakeTransport;
  llm: FakeLlm;
  tts: FakeTts;
  sms: FakeSms;
}

let open: CallSession | undefined;
afterEach(async () => {
  await open?.end();
  open = undefined;
});

async function setup(o: {
  store: TurnStore;
  bookings: BookingStore;
  llm: FakeLlmOptions;
  transcripts?: string[];
  toolFillerMs?: number;
  msPerChar?: number;
}): Promise<Setup> {
  const transport = new FakeTransport();
  const llm = new FakeLlm(o.llm);
  const tts = new FakeTts({ msPerChar: o.msPerChar ?? 5 });
  const sms = new FakeSms();
  const session = new CallSession({
    tenantId: DEMO_TENANT_ID,
    providers: { mode: "fake", asr: new FakeAsr({ transcripts: o.transcripts }), llm, tts },
    store: o.store,
    transport,
    log: LOG,
    playbackTailMs: 0,
    tools: { bookings: o.bookings, sms },
    toolFillerMs: o.toolFillerMs ?? 0,
  });
  await session.start();
  open = session;
  return { session, transport, llm, tts, sms };
}

const completed = (t: FakeTransport) =>
  t.timings().filter((m) => m.endReason === "completed").length;

describe("booking call end to end (fake providers, real Postgres)", () => {
  let sql: Sql;
  let plain: Sql;
  let drop: () => Promise<void>;

  beforeAll(async () => {
    const temp = await createTempDatabase();
    ({ sql, drop } = temp);
    await runMigrations(sql);
    await seed(createDb(sql));
    plain = createSql(temp.url, { max: 1 });
  });

  afterAll(async () => {
    await plain?.end();
    await drop?.();
  });

  it("books a haircut for Saturday at 10, texts a confirmation, and ends with outcome booked", async () => {
    const { session, transport, sms, llm } = await setup({
      store: new PgTurnStore(createDb(sql)),
      bookings: new PgBookingStore(createDb(sql)),
      llm: { script: bookingDemoScript, firstTokenDelayMs: 5, tokenDelayMs: 1 },
      transcripts: BOOKING_DEMO_TRANSCRIPTS,
    });
    expect(llm.requests).toHaveLength(0);

    callerTurn(session); // "Hi, I'd like to book a haircut on Saturday at 10."
    await waitFor(() => completed(transport) === 1, { label: "availability answer" });
    callerTurn(session); // "My name is Sam Lee and my number is 317 555 0100."
    await waitFor(() => completed(transport) === 2, { label: "booking answer", timeoutMs: 5000 });

    // The prompt carried tools and the tenant's local date.
    expect(llm.requests[0]?.tools?.map((t) => t.name)).toEqual([
      "check_availability",
      "book_appointment",
      "send_sms_confirmation",
    ]);
    expect(llm.requests[0]?.systemContext).toMatch(/\d{4}-\d{2}-\d{2} \(today\)/);
    expect(llm.requests[0]?.system).toContain("Demo Barbershop");
    expect(llm.requests[0]?.system).toContain("short acknowledging clause");
    expect(llm.requests[0]?.system).toContain("one or two short sentences");
    expect(llm.requests[0]?.system).toContain("Call check_availability");
    expect(llm.requests[0]?.system).toContain("Before booking, you need the caller's name");
    expect(llm.requests[0]?.system).toContain("If booking succeeds, call send_sms_confirmation");
    expect(llm.requests[1]).toMatchObject({
      system: llm.requests[0]?.system,
      systemContext: llm.requests[0]?.systemContext,
      tools: llm.requests[0]?.tools,
    });

    expect(transport.messages("tool.call").map((m) => [m.name, m.ok])).toEqual([
      ["check_availability", true],
      ["book_appointment", true],
      ["send_sms_confirmation", true],
    ]);
    const first = transport
      .messages("agent.text")
      .filter((m) => m.turnIdx === 1)
      .map((m) => m.delta)
      .join("");
    // Text from two LLM rounds (before and after the tool) reads as one reply.
    expect(first).toMatch(/^Let me check Saturday for you\. Good news, Saturday/);
    const reply = transport
      .messages("agent.text")
      .filter((m) => m.turnIdx === 3)
      .map((m) => m.delta)
      .join("");
    expect(reply).toMatch(/You're all set, Sam Lee: a haircut on Saturday, \w+ \d+ at 10 AM/);
    expect(sms.sent).toHaveLength(1);
    expect(sms.sent[0]?.to).toBe("+13175550100");

    const callId = session.callId;
    await session.end("completed");
    open = undefined;

    const [call] = await plain`select outcome, status from calls where id = ${callId}`;
    expect(call).toMatchObject({ outcome: "booked", status: "completed" });
    const bookings =
      await plain`select call_id, service, customer_name, customer_phone, status from bookings`;
    expect(bookings).toEqual([
      {
        call_id: callId,
        service: "haircut",
        customer_name: "Sam Lee",
        customer_phone: "+13175550100",
        status: "confirmed",
      },
    ]);
    const texts = await plain`select to_phone, status, provider from sms_messages`;
    expect(texts).toEqual([{ to_phone: "+13175550100", status: "sent", provider: "fake" }]);
    const agentTurns = await plain`
      select idx, end_reason, t_tool_start is not null as tools from turns
      where call_id = ${callId} and role = 'agent' order by idx`;
    expect(agentTurns).toEqual([
      { idx: 1, end_reason: "completed", tools: true },
      { idx: 3, end_reason: "completed", tools: true },
    ]);
  });

  it("sets outcome abandoned with no caller turn and no_booking otherwise", async () => {
    const store = new PgTurnStore(createDb(sql));
    const bookings = new PgBookingStore(createDb(sql));
    const a = await setup({ store, bookings, llm: { firstTokenDelayMs: 5 } });
    const abandonedId = a.session.callId;
    await a.session.end("completed");
    const b = await setup({ store, bookings, llm: { firstTokenDelayMs: 5 } });
    callerTurn(b.session);
    await waitFor(() => completed(b.transport) === 1);
    const talkedId = b.session.callId;
    await b.session.end("completed");
    const c = await setup({ store, bookings, llm: { firstTokenDelayMs: 5 } });
    const failedId = c.session.callId;
    await c.session.end("failed");
    open = undefined;
    const rows = await plain<{ id: string; outcome: string }[]>`
      select id, outcome from calls where id in (${abandonedId}, ${talkedId}, ${failedId})`;
    const byId = Object.fromEntries(rows.map((r) => [r.id, r.outcome]));
    expect(byId[abandonedId ?? ""]).toBe("abandoned");
    expect(byId[talkedId ?? ""]).toBe("no_booking");
    expect(byId[failedId ?? ""]).toBe("error");
  });
});

/** A memory store whose booking or availability calls take `delayMs`. */
class SlowStore extends MemoryBookingStore {
  inFlight = 0;
  constructor(private readonly delayMs: number) {
    super([demoTenant(DEMO_TENANT_ID, DEMO_BUSINESS_CONFIG)]);
  }
  override async createBooking(...args: Parameters<MemoryBookingStore["createBooking"]>) {
    this.inFlight++;
    await sleep(this.delayMs);
    this.inFlight--;
    return super.createBooking(...args);
  }
  override async confirmedBetween(...args: Parameters<MemoryBookingStore["confirmedBetween"]>) {
    await sleep(this.delayMs);
    return super.confirmedBetween(...args);
  }
}

const BOOK_INPUT = {
  service: "haircut",
  start: "2030-06-08T10:00", // a Saturday, far enough ahead to stay in the future
  customer_name: "Sam Lee",
  customer_phone: "317 555 0100",
};

describe("tool loop", () => {
  it("barge-in during a tool round aborts the LLM, does not speak the result, and does not double book", async () => {
    const bookings = new SlowStore(300);
    const script: FakeLlmOptions["script"] = (req) => {
      const last = req.messages.at(-1);
      if (Array.isArray(last?.content) && last.content.at(-1)?.type === "tool_result") {
        return { text: "Booked, you are all set." };
      }
      return {
        text: "Let me book that for you.",
        toolCalls: [{ name: "book_appointment", input: BOOK_INPUT }],
      };
    };
    const { session, transport, llm, tts } = await setup({
      store: new MemoryTurnStore(),
      bookings,
      llm: { script, firstTokenDelayMs: 5, tokenDelayMs: 1 },
      transcripts: ["Book me a haircut please.", "Wait, yes, book it please."],
      msPerChar: 55,
    });

    callerTurn(session);
    await waitFor(() => session.state === "speaking" && bookings.inFlight === 1, {
      label: "speaking during tool",
    });
    speak(session, 400); // the caller talks over "Let me book that for you."
    expect(transport.messages("playback.stop")).toHaveLength(1);
    expect(llm.requests[0]?.signal.aborted).toBe(true);
    const stopAt = transport.log.length;

    await waitFor(() => bookings.inFlight === 0 && bookings.bookings.length === 1, {
      label: "tool finished",
    });
    await sleep(100);
    expect(llm.requests).toHaveLength(1); // no round after the tool
    expect(
      transport.log
        .slice(stopAt)
        .filter((e) => e.kind === "json" && e.message.type === "agent.text"),
    ).toHaveLength(0);
    expect(tts.streams.flatMap((t) => t.pushed).join(" ")).not.toContain("Booked");

    // The caller's words become the next turn; the same booking request returns the same booking.
    await session.idle();
    silence(session, 600);
    await waitFor(() => completed(transport) === 1, { label: "next answer", timeoutMs: 5000 });
    expect(bookings.bookings).toHaveLength(1);
    // Every tool call in the history is followed by its result, then the new words.
    const roles = llm.requests[1]?.messages.map((m) =>
      typeof m.content === "string"
        ? m.role
        : `${m.role}:${m.content.map((b) => b.type).join("+")}`,
    );
    expect(roles).toEqual(["user", "assistant:text+tool_use", "user:tool_result+text"]);
  });

  it("speaks the filler line once when a tool is slow and nothing has been said", async () => {
    const bookings = new SlowStore(400);
    let round = 0;
    const script: FakeLlmOptions["script"] = () =>
      round++ === 0
        ? {
            toolCalls: [
              { name: "check_availability", input: { service: "haircut", date: "2030-06-08" } },
            ],
          }
        : { text: "Saturday is wide open." };
    const { session, transport, tts } = await setup({
      store: new MemoryTurnStore(),
      bookings,
      llm: { script, firstTokenDelayMs: 5, tokenDelayMs: 1 },
      toolFillerMs: 100,
    });
    callerTurn(session);
    await waitFor(() => completed(transport) === 1, { label: "answer", timeoutMs: 5000 });
    expect(tts.streams.flatMap((t) => t.pushed)).toEqual([
      TOOL_FILLER_LINE,
      "Saturday is wide open.",
    ]);
    expect(transport.timings()[0]).toMatchObject({ fillerSpoken: true });
    expect(transport.timings()[0]?.toolMs).toBeGreaterThanOrEqual(300);
  });

  it("speaks before the availability lookup when the model already used the silence budget", async () => {
    const store = new MemoryTurnStore();
    let heardAtLookup: string[] = [];
    class ObservedBookingStore extends MemoryBookingStore {
      override async confirmedBetween(...args: Parameters<MemoryBookingStore["confirmedBetween"]>) {
        heardAtLookup = tts.streams.flatMap((t) => t.pushed);
        return super.confirmedBetween(...args);
      }
    }
    const { session, transport, tts } = await setup({
      store,
      bookings: new ObservedBookingStore([demoTenant(DEMO_TENANT_ID, DEMO_BUSINESS_CONFIG)]),
      llm: {
        script: (_request, index) =>
          index === 0
            ? {
                toolCalls: [
                  { name: "check_availability", input: { service: "haircut", date: "2030-06-08" } },
                ],
              }
            : { text: "Saturday is wide open." },
        firstTokenDelayMs: 85,
      },
      toolFillerMs: 50,
    });
    callerTurn(session);
    await waitFor(() => completed(transport) === 1);
    expect(heardAtLookup).toEqual([TOOL_FILLER_LINE]);
    expect(tts.streams.flatMap((t) => t.pushed)).toEqual([
      TOOL_FILLER_LINE,
      "Saturday is wide open.",
    ]);
    await session.idle();
    const detail = store.turns[1]?.latencyDetails;
    expect(detail?.tool_model_ms).toBeGreaterThanOrEqual(50);
    expect(detail?.tool_execution_ms).toEqual(expect.any(Number));
    expect(detail?.t_tts_text_release).toBeLessThan(detail?.t_llm_first_text ?? 0);
  });

  it("does not speak the filler when the tool is fast", async () => {
    let round = 0;
    const script: FakeLlmOptions["script"] = () =>
      round++ === 0
        ? {
            toolCalls: [
              { name: "check_availability", input: { service: "haircut", date: "2030-06-08" } },
            ],
          }
        : { text: "Saturday is wide open." };
    const { session, transport, tts } = await setup({
      store: new MemoryTurnStore(),
      bookings: new MemoryBookingStore([demoTenant(DEMO_TENANT_ID, DEMO_BUSINESS_CONFIG)]),
      llm: { script, firstTokenDelayMs: 5, tokenDelayMs: 1 },
      toolFillerMs: 700,
    });
    callerTurn(session);
    await waitFor(() => completed(transport) === 1);
    expect(tts.streams.flatMap((t) => t.pushed)).toEqual(["Saturday is wide open."]);
    expect(transport.timings()[0]).toMatchObject({ fillerSpoken: false });
  });

  it(`stops after ${MAX_TOOL_ROUNDS} tool rounds and makes the model answer`, async () => {
    const script: FakeLlmOptions["script"] = (request) =>
      request.toolChoice === "none"
        ? { text: "Let's pick a time." }
        : {
            toolCalls: [
              { name: "check_availability", input: { service: "haircut", date: "2030-06-08" } },
            ],
          };
    const { session, transport, llm } = await setup({
      store: new MemoryTurnStore(),
      bookings: new MemoryBookingStore([demoTenant(DEMO_TENANT_ID, DEMO_BUSINESS_CONFIG)]),
      llm: { script, firstTokenDelayMs: 1 },
    });
    callerTurn(session);
    await waitFor(() => completed(transport) === 1);
    expect(llm.requests).toHaveLength(MAX_TOOL_ROUNDS + 1);
    expect(llm.requests.map((r) => r.toolChoice)).toEqual([
      ...Array(MAX_TOOL_ROUNDS).fill("auto"),
      "none",
    ]);
    expect(transport.messages("tool.call")).toHaveLength(MAX_TOOL_ROUNDS);
    expect(
      transport
        .messages("agent.text")
        .map((m) => m.delta)
        .join(""),
    ).toBe("Let's pick a time.");
  });

  it("returns tool errors to the LLM instead of failing the call", async () => {
    let round = 0;
    const script: FakeLlmOptions["script"] = () =>
      round++ === 0
        ? { toolCalls: [{ name: "book_appointment", input: { service: "haircut" } }] }
        : { text: "Sorry, could you repeat that?" };
    const { session, transport, llm } = await setup({
      store: new MemoryTurnStore(),
      bookings: new MemoryBookingStore([demoTenant(DEMO_TENANT_ID, DEMO_BUSINESS_CONFIG)]),
      llm: { script, firstTokenDelayMs: 1 },
    });
    callerTurn(session);
    await waitFor(() => completed(transport) === 1);
    const last = llm.requests[1]?.messages.at(-1);
    expect(Array.isArray(last?.content) && last.content[0]).toMatchObject({
      type: "tool_result",
      isError: true,
    });
    expect(transport.messages("tool.call")[0]).toMatchObject({
      name: "book_appointment",
      ok: false,
    });
    expect(transport.messages("error")).toHaveLength(0);
  });
});

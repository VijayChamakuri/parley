import { afterEach, describe, expect, it } from "vitest";
import { CallSession } from "../src/call-session";
import { createLogger } from "../src/logger";
import { FakeLlm, FakeTts } from "../src/providers/fake";
import type { AsrEvents, AsrProvider, LlmMessage } from "../src/providers/types";
import { MemoryTurnStore } from "../src/turn-store";
import { FakeTransport, TENANT, waitFor } from "./voice-helpers";

// ADR 0009, 15-pause-time: a caller sentence split by a pause into two ASR
// finals must reach the LLM whole, whether or not an end of turn fired
// between the two segments.

class ScriptedAsr implements AsrProvider {
  readonly name = "scripted";
  events: AsrEvents | null = null;
  start(events: AsrEvents) {
    this.events = events;
    return { write() {}, close: async () => {} };
  }
}

let open: CallSession | undefined;
afterEach(async () => {
  await open?.end();
  open = undefined;
});

async function setup(firstTokenDelayMs: number) {
  const asr = new ScriptedAsr();
  const llm = new FakeLlm({ firstTokenDelayMs, reply: () => "Sure." });
  const transport = new FakeTransport();
  const session = new CallSession({
    tenantId: TENANT,
    providers: { mode: "fake", asr, llm, tts: new FakeTts({ msPerChar: 1 }) },
    store: new MemoryTurnStore(),
    transport,
    log: createLogger("silent"),
    playbackTailMs: 0,
  });
  await session.start();
  open = session;
  const events = asr.events;
  if (!events) throw new Error("ASR not started");
  return { events, llm, transport };
}

const lastUserText = (messages: LlmMessage[] | undefined) => {
  const last = messages?.at(-1);
  return typeof last?.content === "string" ? last.content : null;
};

const A = "I'd like a haircut this coming Friday at ten";
const B = "in the morning.";

describe("a sentence split across two ASR finals", () => {
  it("reaches the LLM whole when both finals arrive before the end of turn", async () => {
    const { events, llm, transport } = await setup(5);
    events.onFinal({ text: A });
    events.onFinal({ text: B });
    events.onEndOfTurn({ trigger: "speech_final" });
    await waitFor(() => transport.timings().length === 1);
    expect(llm.requests).toHaveLength(1);
    expect(lastUserText(llm.requests[0]?.messages)).toBe(`${A} ${B}`);
  });

  it("reaches the LLM whole when the end of turn fired between the finals", async () => {
    // The pause outlasts endpointing: the turn ends after A, and B arrives
    // while the agent is still thinking about A.
    const { events, llm, transport } = await setup(150);
    events.onFinal({ text: A });
    events.onEndOfTurn({ trigger: "speech_final" });
    await waitFor(() => llm.requests.length === 1);
    events.onFinal({ text: B });
    events.onEndOfTurn({ trigger: "speech_final" });
    await waitFor(() => transport.timings().some((t) => t.endReason === "completed"));
    expect(transport.timings().map((t) => t.endReason)).toEqual(["superseded", "completed"]);
    expect(lastUserText(llm.requests.at(-1)?.messages)).toBe(`${A} ${B}`);
    // No caller words are lost from the history either.
    const said = (llm.requests.at(-1)?.messages ?? [])
      .filter((m) => m.role === "user")
      .map((m) => m.content)
      .join(" ");
    expect(said).toBe(`${A} ${B}`);
  });
});

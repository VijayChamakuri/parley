import { randomUUID } from "node:crypto";
import { type Db, eq, schema } from "@parley/db";
import type { BargeInSource, EndReason, EotTrigger, TurnTimings } from "@parley/shared";

// Persistence for calls and turns. The Postgres store is used for real
// sessions; the memory store backs tests.

export type CallStatus = "in_progress" | "completed" | "failed";

export interface NewCall {
  tenantId: string;
  channel: "browser" | "phone" | "sim";
  providers: schema.CallProviders;
}

export interface TurnRecord {
  callId: string;
  tenantId: string;
  idx: number;
  role: "caller" | "agent";
  text: string;
  /** Agent turns only. Epoch ms on the gateway clock. */
  timings: TurnTimings | null;
  /** True only when endReason is barge_in. */
  interrupted: boolean;
  /** Agent turns only. */
  endReason: EndReason | null;
  /** How the caller turn ended (on an agent turn: the caller turn it answered). */
  eotTrigger: EotTrigger | null;
  /** What confirmed the barge-in. Set exactly when endReason is barge_in. */
  bargeInSource: BargeInSource | null;
  tBargeInStart: number | null;
  tPlaybackStop: number | null;
}

export interface TurnStore {
  createCall(call: NewCall): Promise<string>;
  saveTurn(turn: TurnRecord): Promise<void>;
  endCall(callId: string, status: CallStatus): Promise<void>;
}

const toDate = (ms: number | null | undefined) => (ms == null ? null : new Date(ms));

export class PgTurnStore implements TurnStore {
  constructor(private readonly db: Db) {}

  async createCall(call: NewCall): Promise<string> {
    const [row] = await this.db
      .insert(schema.calls)
      .values({ tenantId: call.tenantId, channel: call.channel, providers: call.providers })
      .returning({ id: schema.calls.id });
    if (!row) throw new Error("insert into calls returned no row");
    return row.id;
  }

  async saveTurn(turn: TurnRecord): Promise<void> {
    await this.db.insert(schema.turns).values({
      callId: turn.callId,
      tenantId: turn.tenantId,
      idx: turn.idx,
      role: turn.role,
      text: turn.text,
      interrupted: turn.interrupted,
      endReason: turn.endReason,
      eotTrigger: turn.eotTrigger,
      bargeInSource: turn.bargeInSource,
      tSpeechEnd: toDate(turn.timings?.t_speech_end),
      tAsrFinal: toDate(turn.timings?.t_asr_final),
      tLlmFirstToken: toDate(turn.timings?.t_llm_first_token),
      tTtsFirstByte: toDate(turn.timings?.t_tts_first_byte),
      tPlaybackStart: toDate(turn.timings?.t_playback_start),
      tBargeInStart: toDate(turn.tBargeInStart),
      tPlaybackStop: toDate(turn.tPlaybackStop),
    });
  }

  async endCall(callId: string, status: CallStatus): Promise<void> {
    await this.db
      .update(schema.calls)
      .set({ status, endedAt: new Date() })
      .where(eq(schema.calls.id, callId));
  }
}

export class MemoryTurnStore implements TurnStore {
  readonly calls = new Map<string, NewCall & { status: CallStatus }>();
  readonly turns: TurnRecord[] = [];

  async createCall(call: NewCall): Promise<string> {
    const id = randomUUID();
    this.calls.set(id, { ...call, status: "in_progress" });
    return id;
  }

  async saveTurn(turn: TurnRecord): Promise<void> {
    this.turns.push(turn);
  }

  async endCall(callId: string, status: CallStatus): Promise<void> {
    const call = this.calls.get(callId);
    if (call) call.status = status;
  }
}

import { randomUUID } from "node:crypto";
import { and, type Db, eq, schema, sql, withTenant } from "@parley/db";
import {
  type BargeInSource,
  type EndReason,
  type EotTrigger,
  type LlmTiming,
  redactStoredText,
  type TurnLatencyDetails,
  type TurnTimings,
} from "@parley/shared";

// Persistence for calls and turns. The Postgres store is used for real
// sessions; the memory store backs tests. Every Postgres write runs in
// withTenant (row-level security, ADR 0010), and stored turn text has card
// numbers and SSNs masked.

export type CallStatus = "in_progress" | "completed" | "failed";
export type CallOutcome =
  | "booked"
  | "no_booking"
  | "abandoned"
  | "error"
  | "transferred"
  | "voicemail";

export type VoicemailReason =
  | "requested"
  | "no_transfer_number"
  | "over_capacity"
  | "draining"
  | "failure";

export type FailureStage = "asr" | "tts" | "llm";

/** How a call ended when the session decided it (M6): these override the computed outcome. */
export interface CallEnding {
  discardedLlmTiming?: LlmTiming[];
  outcome?: "transferred" | "voicemail";
  voicemailReason?: VoicemailReason;
  /** Last 4 digits of the transfer target. */
  transferToLast4?: string;
}

export interface NewCall {
  tenantId: string;
  channel: "browser" | "phone" | "sim";
  providers: schema.CallProviders;
}

export interface NewPhoneCall extends Omit<NewCall, "channel"> {
  providerCallId: string;
  channel?: "phone" | "sim";
  callerPhone: string | null;
}

export interface TurnRecord {
  callId: string;
  tenantId: string;
  idx: number;
  role: "caller" | "agent";
  text: string;
  /** Agent turns only. Epoch ms on the gateway clock. */
  timings: TurnTimings | null;
  latencyDetails?: TurnLatencyDetails;
  /** True only when endReason is barge_in. */
  interrupted: boolean;
  /** Agent turns only. */
  endReason: EndReason | null;
  /** How the caller turn ended (on an agent turn: the caller turn it answered). */
  eotTrigger: EotTrigger | null;
  /** What confirmed the barge-in. Set exactly when endReason is barge_in. */
  bargeInSource: BargeInSource | null;
  /** First and last tool round (agent turns that used tools). */
  tToolStart: number | null;
  tToolEnd: number | null;
  fillerSpoken: boolean;
  tBargeInStart: number | null;
  tPlaybackStop: number | null;
}

export interface TurnStore {
  createCall(call: NewCall): Promise<string>;
  /** The first stream owns the call and its turns. Retries get the existing ID. */
  claimPhoneCall(call: NewPhoneCall): Promise<{ id: string; claimed: boolean }>;
  saveTurn(turn: TurnRecord): Promise<void>;
  /**
   * Mark the call ended and set its outcome: booked if it has a confirmed
   * booking, else error if it failed, else abandoned if the caller never
   * completed a turn, else no_booking.
   */
  endCall(callId: string, tenantId: string, status: CallStatus, ending?: CallEnding): Promise<void>;
  /** A provider stage failed mid-call (M6): calls.failure_stage and failure_count. */
  recordFailure(callId: string, tenantId: string, stage: FailureStage): Promise<void>;
  /** A warm transfer went out: one call_transfer audit row (no phone number in it). */
  recordTransfer(callId: string, tenantId: string): Promise<void>;
  /** The disclosure finished playing (phone calls; calls.disclosed_at). */
  markDisclosed(callId: string, tenantId: string, at: Date): Promise<void>;
}

const toDate = (ms: number | null | undefined) => (ms == null ? null : new Date(ms));

export class PgTurnStore implements TurnStore {
  constructor(private readonly db: Db) {}

  async createCall(call: NewCall): Promise<string> {
    const [row] = await withTenant(this.db, call.tenantId, (tx) =>
      tx
        .insert(schema.calls)
        .values({ tenantId: call.tenantId, channel: call.channel, providers: call.providers })
        .returning({ id: schema.calls.id }),
    );
    if (!row) throw new Error("insert into calls returned no row");
    return row.id;
  }

  async claimPhoneCall(call: NewPhoneCall): Promise<{ id: string; claimed: boolean }> {
    const c = schema.calls;
    return withTenant(this.db, call.tenantId, async (tx) => {
      const [inserted] = await tx
        .insert(c)
        .values({ ...call, channel: call.channel ?? "phone" })
        .onConflictDoNothing({ target: c.providerCallId })
        .returning({ id: c.id });
      if (inserted) return { id: inserted.id, claimed: true };

      const [existing] = await tx
        .select({ id: c.id })
        .from(c)
        .where(and(eq(c.providerCallId, call.providerCallId), eq(c.tenantId, call.tenantId)));
      if (!existing) throw new Error("could not resolve existing phone call");
      return { id: existing.id, claimed: false };
    });
  }

  async saveTurn(turn: TurnRecord): Promise<void> {
    await withTenant(this.db, turn.tenantId, (tx) =>
      tx.insert(schema.turns).values({
        callId: turn.callId,
        tenantId: turn.tenantId,
        idx: turn.idx,
        role: turn.role,
        text: redactStoredText(turn.text),
        interrupted: turn.interrupted,
        endReason: turn.endReason,
        eotTrigger: turn.eotTrigger,
        bargeInSource: turn.bargeInSource,
        tSpeechEnd: toDate(turn.timings?.t_speech_end),
        tAsrFinal: toDate(turn.timings?.t_asr_final),
        tLlmFirstToken: toDate(turn.timings?.t_llm_first_token),
        tTtsFirstByte: toDate(turn.timings?.t_tts_first_byte),
        tPlaybackStart: toDate(turn.timings?.t_playback_start),
        latencyDetails: turn.latencyDetails,
        tToolStart: toDate(turn.tToolStart),
        tToolEnd: toDate(turn.tToolEnd),
        fillerSpoken: turn.fillerSpoken,
        tBargeInStart: toDate(turn.tBargeInStart),
        tPlaybackStop: toDate(turn.tPlaybackStop),
      }),
    );
  }

  async markDisclosed(callId: string, tenantId: string, at: Date): Promise<void> {
    const c = schema.calls;
    await withTenant(this.db, tenantId, (tx) =>
      tx
        .update(c)
        .set({ disclosedAt: at })
        .where(and(eq(c.id, callId), eq(c.tenantId, tenantId))),
    );
  }

  async endCall(
    callId: string,
    tenantId: string,
    status: CallStatus,
    ending: CallEnding = {},
  ): Promise<void> {
    const c = schema.calls;
    // The outcome comes from the database's own rows, so a booking made by a
    // retried request still counts. A transfer or voicemail outcome the
    // session decided wins (M6).
    const computed = sql`case
      when exists (select 1 from ${schema.bookings} b
                   where b.call_id = ${c.id} and b.tenant_id = ${c.tenantId} and b.status = 'confirmed')
        then 'booked'
      when ${status} = 'failed' then 'error'
      when not exists (select 1 from ${schema.turns} t
                       where t.call_id = ${c.id} and t.tenant_id = ${c.tenantId} and t.role = 'caller')
        then 'abandoned'
      else 'no_booking' end::call_outcome`;
    const outcome = ending.outcome ? sql`${ending.outcome}::call_outcome` : computed;
    await withTenant(this.db, tenantId, (tx) =>
      tx
        .update(c)
        .set({
          status,
          endedAt: new Date(),
          outcome,
          ...(ending.discardedLlmTiming?.length
            ? {
                providers: sql`coalesce(${c.providers}, '{}'::jsonb) || ${JSON.stringify({
                  discardedLlmTiming: ending.discardedLlmTiming,
                })}::jsonb`,
              }
            : {}),
          ...(ending.voicemailReason ? { voicemailReason: ending.voicemailReason } : {}),
          ...(ending.transferToLast4 ? { transferToLast4: ending.transferToLast4 } : {}),
        })
        .where(and(eq(c.id, callId), eq(c.tenantId, tenantId))),
    );
  }

  async recordFailure(callId: string, tenantId: string, stage: FailureStage): Promise<void> {
    const c = schema.calls;
    await withTenant(this.db, tenantId, (tx) =>
      tx
        .update(c)
        .set({ failureStage: stage, failureCount: sql`${c.failureCount} + 1` })
        .where(and(eq(c.id, callId), eq(c.tenantId, tenantId))),
    );
  }

  async recordTransfer(callId: string, tenantId: string): Promise<void> {
    await withTenant(this.db, tenantId, (tx) =>
      tx.insert(schema.auditLog).values({
        tenantId,
        userId: null,
        action: "call_transfer",
        targetType: "call",
        targetId: callId,
        meta: { reason: "caller_request" },
      }),
    );
  }
}

export class MemoryTurnStore implements TurnStore {
  readonly calls = new Map<
    string,
    NewCall &
      Partial<Omit<NewPhoneCall, "channel">> & {
        status: CallStatus;
        outcome?: CallOutcome;
        ending?: CallEnding;
        failures?: FailureStage[];
      }
  >();
  readonly transfers: string[] = [];
  readonly turns: TurnRecord[] = [];

  async createCall(call: NewCall): Promise<string> {
    const id = randomUUID();
    this.calls.set(id, { ...call, status: "in_progress" });
    return id;
  }

  async claimPhoneCall(call: NewPhoneCall): Promise<{ id: string; claimed: boolean }> {
    for (const [id, existing] of this.calls) {
      if (existing.providerCallId !== call.providerCallId) continue;
      if (existing.tenantId !== call.tenantId)
        throw new Error("could not resolve existing phone call");
      return { id, claimed: false };
    }
    const id = randomUUID();
    this.calls.set(id, { ...call, channel: call.channel ?? "phone", status: "in_progress" });
    return { id, claimed: true };
  }

  async saveTurn(turn: TurnRecord): Promise<void> {
    this.turns.push({ ...turn, text: redactStoredText(turn.text) });
  }

  readonly disclosed = new Map<string, Date>();

  async markDisclosed(callId: string, _tenantId: string, at: Date): Promise<void> {
    this.disclosed.set(callId, at);
  }

  /** Call ids the test says have a confirmed booking (no bookings table here). */
  readonly bookedCalls = new Set<string>();

  async endCall(
    callId: string,
    tenantId: string,
    status: CallStatus,
    ending: CallEnding = {},
  ): Promise<void> {
    const call = this.calls.get(callId);
    if (!call || call.tenantId !== tenantId) return;
    call.status = status;
    call.ending = ending;
    call.outcome = ending.outcome
      ? ending.outcome
      : this.bookedCalls.has(callId)
        ? "booked"
        : status === "failed"
          ? "error"
          : this.turns.some((t) => t.callId === callId && t.role === "caller")
            ? "no_booking"
            : "abandoned";
  }

  async recordFailure(callId: string, _tenantId: string, stage: FailureStage): Promise<void> {
    const call = this.calls.get(callId);
    if (call) call.failures = [...(call.failures ?? []), stage];
  }

  async recordTransfer(callId: string): Promise<void> {
    this.transfers.push(callId);
  }
}

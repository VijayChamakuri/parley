import type { TurnLatencyDetails, TurnTimings } from "@parley/shared";
import type { CallStatus, FailureStage, VoicemailReason } from "../turn-store";

// What a call session reports to telemetry (M6, ADR 0011). Attributes carry
// ids, counts, stages and codes only, never caller words or phone numbers.

export interface TurnReport {
  idx: number;
  endReason: string;
  timings: TurnTimings;
  latencyDetails: TurnLatencyDetails;
  tToolStart: number | null;
  tToolEnd: number | null;
}

export interface CallTelemetry {
  callStarted(callId: string): void;
  turnRecorded(turn: TurnReport): void;
  failure(stage: FailureStage): void;
  voicemail(reason: VoicemailReason): void;
  transfer(): void;
  callEnded(status: CallStatus): void;
}

export const NOOP_CALL_TELEMETRY: CallTelemetry = {
  callStarted() {},
  turnRecorded() {},
  failure() {},
  voicemail() {},
  transfer() {},
  callEnded() {},
};

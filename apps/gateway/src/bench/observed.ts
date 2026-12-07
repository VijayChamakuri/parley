import type { Sql } from "@parley/db";
import {
  type LlmTiming,
  localDate,
  localTime,
  type TurnLatencyDetails,
  WEEKDAY_NAMES,
  weekdayOf,
} from "@parley/shared";
import type { AgentInput, ObservedCall } from "./score";

export interface CallRow {
  id: string;
  provider_call_id: string;
  outcome: string | null;
  channel: string;
  mode: string | null;
  status: string;
  timezone: string;
  real_sms_sent: number;
  /** calls.providers: which ASR, LLM and TTS served the call. */
  providers: {
    asr?: string;
    llm?: string;
    llmModel?: string | null;
    tts?: string;
    ttsModel?: string | null;
    discardedLlmTiming?: LlmTiming[];
  } | null;
}

/** "deepgram-aura (aura-2-thalia-en)", or just the name when no model was recorded. */
export function ttsLabel(providers: CallRow["providers"]): string | null {
  if (!providers?.tts) return null;
  return providers.ttsModel ? `${providers.tts} (${providers.ttsModel})` : providers.tts;
}

/** The distinct providers a run's calls used, so reports say which TTS produced them. */
export function runProviders(rows: readonly CallRow[]) {
  const distinct = (values: (string | null | undefined)[]) =>
    [...new Set(values.filter((v): v is string => Boolean(v)))].sort();
  return {
    asr: distinct(rows.map((r) => r.providers?.asr)),
    llm: distinct(
      rows.map((r) =>
        r.providers?.llm
          ? r.providers.llmModel
            ? `${r.providers.llm} (${r.providers.llmModel})`
            : r.providers.llm
          : null,
      ),
    ),
    tts: distinct(rows.map((r) => ttsLabel(r.providers))),
  };
}

const SLOT =
  /\b(?:\d{1,2}(?::[0-5]\d)?\s*(?:a\.?m\.?|p\.?m\.?)|\d{1,2}:[0-5]\d|noon|midnight|today|tomorrow|Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday)\b/i;

export function offersAlternative(text: string | null): boolean {
  if (!text) return false;
  // Require the proposed slot inside the question, so "Would that work?"
  // does not borrow a date from an earlier statement.
  const proposals = text
    .replace(/\b([ap])\.m\./gi, "$1m")
    .matchAll(
      /\b(?:(?:would|does)\s+([^?!.]+?)\s+work(?:\s+for you)?|can you do\s+([^?!.]+))\s*\?/gi,
    );
  for (const match of proposals) {
    if (SLOT.test(match[1] ?? match[2] ?? "")) return true;
  }
  const explicitOffer = /\b(offer|instead|alternative|how about|could do)\b/i;
  const availability = /\b(available|openings?)\b/i;
  const bookingConfirmation = /\b(?:shall|should|can|may) I book\b|\bwould you like me to book\b/i;
  return (
    SLOT.test(text) &&
    (explicitOffer.test(text) || (availability.test(text) && !bookingConfirmation.test(text)))
  );
}

/**
 * Did the agent offer an alternative slot in this call? Turns recorded since
 * ADR 0009 carry offered_starts, the tool-backed times the agent spoke; when
 * any turn has it, that decides. Older calls fall back to the wording match.
 */
export function callOffersAlternative(
  turns: readonly { text: string | null; latency_details?: TurnLatencyDetails | null }[],
): boolean {
  const structured = turns.filter((t) => t.latency_details?.offered_starts !== undefined);
  if (structured.length) {
    return structured.some((t) => (t.latency_details?.offered_starts?.length ?? 0) > 0);
  }
  return turns.some(({ text }) => offersAlternative(text));
}

export async function readCallRows(sql: Sql, callSids: string[]): Promise<CallRow[]> {
  return sql<CallRow[]>`
    select c.id, c.provider_call_id, c.outcome, c.channel, c.providers->>'mode' as mode,
           c.providers,
           c.status, tenant.timezone,
      (select count(*)::int from sms_messages s
       join bookings b on b.id = s.booking_id and b.tenant_id = s.tenant_id
       where b.call_id = c.id and b.tenant_id = c.tenant_id and s.provider <> 'fake'
         and s.status = 'sent') as real_sms_sent
    from calls c join tenants tenant on tenant.id = c.tenant_id
    where c.provider_call_id in ${sql(callSids)}`;
}

export async function readObserved(sql: Sql, calls: CallRow[]): Promise<Map<string, ObservedCall>> {
  const ids = calls.map((c) => c.id);
  if (!ids.length) return new Map();
  const ms = (column: string) => sql.unsafe(`(extract(epoch from ${column}) * 1000)::float8`);
  const [turns, bookings] = await Promise.all([
    sql<(AgentInput & { call_id: string; text: string | null })[]>`
      select t.call_id, t.idx, t.text, t.end_reason, t.latency_details, t.filler_spoken,
        ${ms("t.t_tool_start")} as t_tool_start,
        ${ms("t.t_speech_end")} as t_speech_end,
        ${ms("t.t_asr_final")} as t_asr_final,
        ${ms("t.t_llm_first_token")} as t_llm_first_token,
        ${ms("t.t_tts_first_byte")} as t_tts_first_byte,
        ${ms("t.t_playback_start")} as t_playback_start,
        ${ms("t.t_barge_in_start")} as t_barge_in_start,
        ${ms("t.t_playback_stop")} as t_playback_stop
      from turns t join calls c on c.id = t.call_id and c.tenant_id = t.tenant_id
      where t.call_id in ${sql(ids)} and t.role = 'agent'
      order by t.call_id, t.idx`,
    sql<{ call_id: string; service: string; start_at_ms: number }[]>`
      select b.call_id, b.service, ${ms("b.start_at")} as start_at_ms
      from bookings b join calls c on c.id = b.call_id and c.tenant_id = b.tenant_id
      where b.call_id in ${sql(ids)} and b.status = 'confirmed'
      order by b.call_id, b.start_at`,
  ]);
  return new Map(
    calls.map((c) => {
      const callTurns = turns.filter((turn) => turn.call_id === c.id);
      return [
        c.provider_call_id,
        {
          id: c.id,
          channel: c.channel,
          status: c.status,
          outcome: c.outcome,
          mode: c.mode,
          real_sms_sent: c.real_sms_sent,
          discarded_llm_timing: c.providers?.discardedLlmTiming,
          offers_alternative: callOffersAlternative(callTurns),
          turns: callTurns.map(({ call_id: _callId, text: _text, ...turn }) => turn),
          bookings: bookings
            .filter((b) => b.call_id === c.id)
            .map((b) => {
              const at = new Date(b.start_at_ms);
              return {
                service: b.service,
                weekday: WEEKDAY_NAMES[weekdayOf(localDate(at, c.timezone))].toLowerCase(),
                start: localTime(at, c.timezone),
                start_at_ms: b.start_at_ms,
              };
            }),
        },
      ];
    }),
  );
}

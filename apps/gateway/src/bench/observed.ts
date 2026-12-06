import type { Sql } from "@parley/db";
import { localDate, localTime, WEEKDAY_NAMES, weekdayOf } from "@parley/shared";
import type { AgentInput, ObservedCall } from "./score";

interface CallRow {
  id: string;
  provider_call_id: string;
  outcome: string | null;
  channel: string;
  mode: string | null;
  status: string;
  timezone: string;
  real_sms_sent: number;
}

export async function readCallRows(sql: Sql, callSids: string[]): Promise<CallRow[]> {
  return sql<CallRow[]>`
    select c.id, c.provider_call_id, c.outcome, c.channel, c.providers->>'mode' as mode,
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
      select t.call_id, t.idx, t.text, t.end_reason,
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
          // Require an actionable day or time alongside the language of an offer.
          offers_alternative: callTurns.some(
            ({ text }) =>
              text !== null &&
              /\b(offer|instead|available|opening|alternative|how about|could do)\b/i.test(text) &&
              /\b(\d{1,2}(?::\d{2})?\s*(?:a\.?m\.?|p\.?m\.?)|\d{1,2}:\d{2}|noon|Tuesday|Wednesday|Thursday|Friday|Saturday)\b/i.test(
                text,
              ),
          ),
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

import type { Sql } from "./client";
import { type TenantSql, withTenantSql } from "./tenant";

// Read queries for the dashboard. Every query runs in withTenantSql (row-level
// security, ADR 0010) for the signed-in user's tenant and is also filtered by
// tenant_id. Use a plain postgres.js client (createSql), not one wrapped by
// drizzle, so timestamps come back as Date objects.

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface TenantInfo {
  id: string;
  name: string;
  timeZone: string;
}

export type CallOutcome =
  | "booked"
  | "no_booking"
  | "abandoned"
  | "error"
  | "transferred"
  | "voicemail";

export interface CallSummary {
  id: string;
  channel: "browser" | "phone" | "sim";
  status: "in_progress" | "completed" | "failed";
  outcome: CallOutcome | null;
  /** M6: why the call became a voicemail. */
  voicemailReason: string | null;
  /** M6: last 4 digits of the transfer target. */
  transferToLast4: string | null;
  startedAt: Date;
  endedAt: Date | null;
  durationMs: number | null;
  turnCount: number;
  callerLastFour: string | null;
}

export interface TurnView {
  idx: number;
  role: "caller" | "agent";
  text: string;
  interrupted: boolean;
  endReason: string | null;
  eotTrigger: string | null;
  bargeInSource: string | null;
  fillerSpoken: boolean;
  /** t_playback_start - t_speech_end. */
  turnLatencyMs: number | null;
  /** t_tool_end - t_tool_start. */
  toolMs: number | null;
  /** t_playback_stop - t_barge_in_start. */
  bargeInLatencyMs: number | null;
}

export interface BookingView {
  id: string;
  callId: string | null;
  customerName: string;
  customerPhone: string;
  service: string;
  startAt: Date;
  endAt: Date;
  status: "confirmed" | "cancelled";
  createdAt: Date;
}

export interface SmsView {
  id: string;
  bookingId: string;
  toPhone: string;
  body: string;
  status: "sent" | "failed";
  provider: string;
  error: string | null;
  createdAt: Date;
}

export interface RecordingView {
  storage: "local" | "s3";
  storageKey: string;
  bytes: number;
  durationMs: number;
}

async function recordingTx(
  tx: TenantSql,
  tenantId: string,
  callId: string,
): Promise<RecordingView | null> {
  const [row] = await tx<RecordingView[]>`
    select r.storage, r.storage_key as "storageKey", r.bytes, r.duration_ms as "durationMs"
    from recordings r join calls c on c.id = r.call_id and c.tenant_id = r.tenant_id
    where c.tenant_id = ${tenantId} and c.id = ${callId} and r.format = 'wav'`;
  return row ?? null;
}

export async function getRecording(
  sql: Sql,
  tenantId: string,
  callId: string,
): Promise<RecordingView | null> {
  if (!UUID.test(callId)) return null;
  return withTenantSql(sql, tenantId, (tx) => recordingTx(tx, tenantId, callId));
}

export interface CallDetail {
  call: CallSummary & { providers: unknown };
  turns: TurnView[];
  bookings: BookingView[];
  sms: SmsView[];
  recording: RecordingView | null;
}

export async function getTenantInfo(sql: Sql, tenantId: string): Promise<TenantInfo | null> {
  const [row] = await withTenantSql(
    sql,
    tenantId,
    (tx) => tx<{ id: string; name: string; timezone: string }[]>`
      select id, name, timezone from tenants where id = ${tenantId}`,
  );
  return row ? { id: row.id, name: row.name, timeZone: row.timezone } : null;
}

/** Most recent calls first. */
export async function listCalls(
  sql: Sql,
  tenantId: string,
  limit = 100,
  filter: { outcome?: CallOutcome } = {},
): Promise<CallSummary[]> {
  return withTenantSql(sql, tenantId, async (tx) => [
    ...(await tx<CallSummary[]>`
    select c.id, c.channel, c.status, c.outcome,
           c.voicemail_reason as "voicemailReason", c.transfer_to_last4 as "transferToLast4",
           right(c.caller_phone, 4) as "callerLastFour",
           c.started_at as "startedAt", c.ended_at as "endedAt",
           (extract(epoch from c.ended_at - c.started_at) * 1000)::int as "durationMs",
           (select count(*)::int from turns t where t.call_id = c.id and t.tenant_id = c.tenant_id) as "turnCount"
    from calls c
    where c.tenant_id = ${tenantId}
      and (${filter.outcome ?? null}::call_outcome is null or c.outcome = ${filter.outcome ?? null}::call_outcome)
    order by c.started_at desc, c.id
    limit ${limit}`),
  ]);
}

/** One call with its turns, bookings and texts, or null if it is not this tenant's. */
export async function getCallDetail(
  sql: Sql,
  tenantId: string,
  callId: string,
): Promise<CallDetail | null> {
  if (!UUID.test(callId)) return null;
  return withTenantSql(sql, tenantId, (tx) => callDetailTx(tx, tenantId, callId));
}

async function callDetailTx(
  sql: TenantSql,
  tenantId: string,
  callId: string,
): Promise<CallDetail | null> {
  const [call] = await sql<(CallSummary & { providers: unknown })[]>`
    select c.id, c.channel, c.status, c.outcome, c.providers,
           c.voicemail_reason as "voicemailReason", c.transfer_to_last4 as "transferToLast4",
           right(c.caller_phone, 4) as "callerLastFour",
           c.started_at as "startedAt", c.ended_at as "endedAt",
           (extract(epoch from c.ended_at - c.started_at) * 1000)::int as "durationMs",
           (select count(*)::int from turns t where t.call_id = c.id and t.tenant_id = c.tenant_id) as "turnCount"
    from calls c
    where c.tenant_id = ${tenantId} and c.id = ${callId}`;
  if (!call) return null;

  const ms = (a: string, b: string) => sql.unsafe(`(extract(epoch from ${a} - ${b}) * 1000)::int`);
  const turns = await sql<TurnView[]>`
    select idx, role, coalesce(text, '') as text, interrupted,
           end_reason as "endReason", eot_trigger as "eotTrigger",
           barge_in_source as "bargeInSource", filler_spoken as "fillerSpoken",
           ${ms("t_playback_start", "t_speech_end")} as "turnLatencyMs",
           ${ms("t_tool_end", "t_tool_start")} as "toolMs",
           ${ms("t_playback_stop", "t_barge_in_start")} as "bargeInLatencyMs"
    from turns
    where tenant_id = ${tenantId} and call_id = ${callId}
    order by idx`;
  const bookings = await sql<BookingView[]>`
    select id, call_id as "callId", customer_name as "customerName",
           customer_phone as "customerPhone", service, start_at as "startAt",
           end_at as "endAt", status, created_at as "createdAt"
    from bookings
    where tenant_id = ${tenantId} and call_id = ${callId}
    order by start_at`;
  const sms = await sql<SmsView[]>`
    select s.id, s.booking_id as "bookingId", s.to_phone as "toPhone", s.body, s.status,
           s.provider, s.error, s.created_at as "createdAt"
    from sms_messages s
    join bookings b on b.id = s.booking_id and b.tenant_id = s.tenant_id
    where s.tenant_id = ${tenantId} and b.call_id = ${callId}
    order by s.created_at`;
  const recording = await recordingTx(sql, tenantId, callId);
  return { call, turns: [...turns], bookings: [...bookings], sms: [...sms], recording };
}

/** Upcoming bookings soonest first; past bookings most recent first. */
export async function listBookings(
  sql: Sql,
  tenantId: string,
  now: Date,
  pastLimit = 50,
): Promise<{ upcoming: BookingView[]; past: BookingView[] }> {
  return withTenantSql(sql, tenantId, async (tx) => {
    const columns = tx`id, call_id as "callId", customer_name as "customerName",
    customer_phone as "customerPhone", service, start_at as "startAt", end_at as "endAt",
    status, created_at as "createdAt"`;
    const upcoming = await tx<BookingView[]>`
    select ${columns} from bookings
    where tenant_id = ${tenantId} and end_at > ${now}
    order by start_at, id`;
    const past = await tx<BookingView[]>`
    select ${columns} from bookings
    where tenant_id = ${tenantId} and end_at <= ${now}
    order by start_at desc, id
    limit ${pastLimit}`;
    return { upcoming: [...upcoming], past: [...past] };
  });
}

/** One booking by id, or null if it is not this tenant's. */
export async function getBooking(
  sql: Sql,
  tenantId: string,
  bookingId: string,
): Promise<BookingView | null> {
  if (!UUID.test(bookingId)) return null;
  const [row] = await withTenantSql(
    sql,
    tenantId,
    (tx) => tx<BookingView[]>`
      select id, call_id as "callId", customer_name as "customerName",
             customer_phone as "customerPhone", service, start_at as "startAt",
             end_at as "endAt", status, created_at as "createdAt"
      from bookings where tenant_id = ${tenantId} and id = ${bookingId}`,
  );
  return row ?? null;
}

/** The caller's full number for an owner's reveal; null if the call is not this tenant's. */
export async function getCallerPhone(
  sql: Sql,
  tenantId: string,
  callId: string,
): Promise<{ callerPhone: string | null } | null> {
  if (!UUID.test(callId)) return null;
  const [row] = await withTenantSql(
    sql,
    tenantId,
    (tx) => tx<{ callerPhone: string | null }[]>`
      select caller_phone as "callerPhone" from calls
      where tenant_id = ${tenantId} and id = ${callId}`,
  );
  return row ?? null;
}

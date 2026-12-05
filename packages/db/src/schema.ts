import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

// Every tenant-owned table carries tenant_id. Row-level security arrives in M5.

const timestamptz = (name: string) => timestamp(name, { withTimezone: true, precision: 3 });

export interface CallProviders {
  mode: "fake" | "real";
  asr: string;
  llm: string;
  llmModel: string | null;
  tts: string;
}

export const callChannel = pgEnum("call_channel", ["browser", "phone", "sim"]);
export const callStatus = pgEnum("call_status", ["in_progress", "completed", "failed"]);
export const turnRole = pgEnum("turn_role", ["caller", "agent"]);
/** Why an agent turn ended. Only barge_in sets interrupted. */
export const turnEndReason = pgEnum("turn_end_reason", [
  "completed",
  "barge_in",
  "superseded",
  "provider_error",
  "call_ended",
]);
/** What ended the caller's turn (also copied onto the agent turn that answered it). */
export const eotTrigger = pgEnum("eot_trigger", ["speech_final", "silence_timer", "utterance_end"]);
/** What confirmed a barge-in. Set exactly when end_reason = barge_in. */
export const bargeInSource = pgEnum("barge_in_source", ["partial", "final", "end_of_turn"]);

export const tenants = pgTable("tenants", {
  id: uuid("id").primaryKey().default(sql`gen_random_uuid()`),
  name: text("name").notNull(),
  createdAt: timestamptz("created_at").notNull().defaultNow(),
});

export const calls = pgTable(
  "calls",
  {
    id: uuid("id").primaryKey().default(sql`gen_random_uuid()`),
    tenantId: uuid("tenant_id")
      .notNull()
      .references(() => tenants.id),
    channel: callChannel("channel").notNull(),
    status: callStatus("status").notNull().default("in_progress"),
    startedAt: timestamptz("started_at").notNull().defaultNow(),
    endedAt: timestamptz("ended_at"),
    /** Which providers served the call, e.g. {"mode":"real","llmModel":"..."}. For measurement. */
    providers: jsonb("providers").$type<CallProviders>(),
  },
  (t) => [
    index("calls_tenant_id_idx").on(t.tenantId),
    // Target of the turns (call_id, tenant_id) foreign key.
    unique("calls_id_tenant_id_unique").on(t.id, t.tenantId),
  ],
);

export const turns = pgTable(
  "turns",
  {
    id: uuid("id").primaryKey().default(sql`gen_random_uuid()`),
    callId: uuid("call_id").notNull(),
    tenantId: uuid("tenant_id")
      .notNull()
      .references(() => tenants.id),
    idx: integer("idx").notNull(),
    role: turnRole("role").notNull(),
    text: text("text"),
    // Latency model timestamps, AGENTS.md section 3.
    tSpeechEnd: timestamptz("t_speech_end"),
    tAsrFinal: timestamptz("t_asr_final"),
    tLlmFirstToken: timestamptz("t_llm_first_token"),
    tTtsFirstByte: timestamptz("t_tts_first_byte"),
    tPlaybackStart: timestamptz("t_playback_start"),
    // Barge-in: caller speech onset during playback, and when playback.stop was sent.
    tBargeInStart: timestamptz("t_barge_in_start"),
    tPlaybackStop: timestamptz("t_playback_stop"),
    interrupted: boolean("interrupted").notNull().default(false),
    /** Agent turns only. */
    endReason: turnEndReason("end_reason"),
    eotTrigger: eotTrigger("eot_trigger"),
    bargeInSource: bargeInSource("barge_in_source"),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
  },
  (t) => [
    index("turns_tenant_id_idx").on(t.tenantId),
    index("turns_call_id_idx").on(t.callId),
    uniqueIndex("turns_call_id_idx_unique").on(t.callId, t.idx),
    // A turn's tenant must be its call's tenant.
    foreignKey({
      name: "turns_call_id_tenant_id_calls_fk",
      columns: [t.callId, t.tenantId],
      foreignColumns: [calls.id, calls.tenantId],
    }).onDelete("cascade"),
    // interrupted means exactly "ended by barge-in".
    check(
      "turns_interrupted_matches_end_reason",
      sql`${t.endReason} is null or ${t.interrupted} = (${t.endReason} = 'barge_in')`,
    ),
    // A barge-in always records what confirmed it, and nothing else does.
    // Added NOT VALID in migration 0003: barge_in rows from before the column
    // exist with a NULL source and stay as they are.
    check(
      "turns_barge_in_source_matches_end_reason",
      sql`${t.endReason} is null or (${t.endReason} = 'barge_in') = (${t.bargeInSource} is not null)`,
    ),
  ],
);

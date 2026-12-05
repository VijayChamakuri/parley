import { sql } from "drizzle-orm";
import {
  boolean,
  index,
  integer,
  pgEnum,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

// Every tenant-owned table carries tenant_id. Row-level security arrives in M5.

const timestamptz = (name: string) => timestamp(name, { withTimezone: true, precision: 3 });

export const callChannel = pgEnum("call_channel", ["browser", "phone", "sim"]);
export const callStatus = pgEnum("call_status", ["in_progress", "completed", "failed"]);
export const turnRole = pgEnum("turn_role", ["caller", "agent"]);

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
  },
  (t) => [index("calls_tenant_id_idx").on(t.tenantId)],
);

export const turns = pgTable(
  "turns",
  {
    id: uuid("id").primaryKey().default(sql`gen_random_uuid()`),
    callId: uuid("call_id")
      .notNull()
      .references(() => calls.id, { onDelete: "cascade" }),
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
    interrupted: boolean("interrupted").notNull().default(false),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
  },
  (t) => [
    index("turns_tenant_id_idx").on(t.tenantId),
    index("turns_call_id_idx").on(t.callId),
    uniqueIndex("turns_call_id_idx_unique").on(t.callId, t.idx),
  ],
);

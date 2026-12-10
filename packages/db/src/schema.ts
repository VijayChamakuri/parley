import {
  type BusinessConfig,
  type LlmTiming,
  PHONE_RECORDING_NOTICE,
  type TurnLatencyDetails,
} from "@parley/shared";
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

// Every tenant-owned table carries tenant_id. Since M5 (ADR 0010) row-level
// security limits each of them, and tenants itself, to the tenant set with
// set_config('app.tenant_id', ...) for the app role (migration 0008 and
// withTenant in tenant.ts). A new tenant-owned table must be added to
// TENANT_TABLES in tenant.ts and to the RLS migration; the isolation test
// fails otherwise.

const timestamptz = (name: string) => timestamp(name, { withTimezone: true, precision: 3 });

export interface CallProviders {
  /** Timing for speculation discarded when the call ended before another turn. */
  discardedLlmTiming?: LlmTiming[];
  mode: "fake" | "real";
  asr: string;
  llm: string;
  llmModel: string | null;
  tts: string;
  /** TTS model or voice (for example aura-2-thalia-en). Absent before ADR 0007. */
  ttsModel?: string | null;
}

export const callChannel = pgEnum("call_channel", ["browser", "phone", "sim"]);
export const callStatus = pgEnum("call_status", ["in_progress", "completed", "failed"]);
/** Set when the call ends: booked, no_booking, abandoned (no caller turn) or error. */
export const callOutcome = pgEnum("call_outcome", [
  "booked",
  "no_booking",
  "abandoned",
  "error",
  // M6: handed to a person, or ended as a voicemail.
  "transferred",
  "voicemail",
]);
/** Why a call became a voicemail (M6, ADR 0011). */
export const voicemailReason = pgEnum("voicemail_reason", [
  "requested",
  "no_transfer_number",
  "over_capacity",
  "draining",
  "failure",
]);
export const bookingStatus = pgEnum("booking_status", ["confirmed", "cancelled"]);
export const smsStatus = pgEnum("sms_status", ["sent", "failed"]);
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

export const tenantPlan = pgEnum("tenant_plan", ["free", "pro"]);
/** Stripe subscription statuses (ADR 0010). */
export const subscriptionStatus = pgEnum("subscription_status", [
  "incomplete",
  "incomplete_expired",
  "trialing",
  "active",
  "past_due",
  "canceled",
  "unpaid",
  "paused",
]);

export const tenants = pgTable(
  "tenants",
  {
    id: uuid("id").primaryKey().default(sql`gen_random_uuid()`),
    name: text("name").notNull(),
    /** IANA time zone of the business; all hours and bookings are local to it. */
    timezone: text("timezone").notNull().default("America/Indiana/Indianapolis"),
    /** Hours, slot length and services (Zod: businessConfigSchema in @parley/shared). */
    businessConfig: jsonb("business_config").$type<BusinessConfig>(),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
    /** Calls older than this many days are purged by pnpm retention:run (M5). */
    retentionDays: integer("retention_days").notNull().default(30),
    /** Played before the greeting on every phone call (M5, docs/consent.md). */
    disclosureText: text("disclosure_text").notNull().default(PHONE_RECORDING_NOTICE),
    /** The business's own line (E.164); routes inbound phone calls to the tenant. */
    phoneNumber: text("phone_number").unique(),
    plan: tenantPlan("plan").notNull().default("free"),
    stripeCustomerId: text("stripe_customer_id").unique(),
    subscriptionStatus: subscriptionStatus("subscription_status"),
    /** Stripe `created` time of the last applied subscription event; older events are ignored (M6). */
    subscriptionEventAt: timestamptz("subscription_event_at"),
    /** Where transfer_to_human sends a caller (E.164); null means nobody, so voicemail (M6). */
    transferPhone: text("transfer_phone"),
  },
  (t) => [
    check("tenants_retention_days_min", sql`${t.retentionDays} >= 1`),
    check("tenants_disclosure_text_not_blank", sql`btrim(${t.disclosureText}) <> ''`),
    check("tenants_phone_number_e164", sql`${t.phoneNumber} ~ '^\\+[1-9][0-9]{7,14}$'`),
    check("tenants_transfer_phone_e164", sql`${t.transferPhone} ~ '^\\+[1-9][0-9]{7,14}$'`),
  ],
);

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
    outcome: callOutcome("outcome"),
    providerCallId: text("provider_call_id").unique(),
    callerPhone: text("caller_phone"),
    /** When the disclosure's audio finished playing (phone calls, M5). */
    disclosedAt: timestamptz("disclosed_at"),
    /** M6: why the call became a voicemail (outcome voicemail). */
    voicemailReason: voicemailReason("voicemail_reason"),
    /** M6: last 4 digits of the transfer target (outcome transferred); never the full number. */
    transferToLast4: text("transfer_to_last4"),
    /** M6: the last provider stage that failed (asr, tts or llm), and how many failures. */
    failureStage: text("failure_stage"),
    failureCount: integer("failure_count").notNull().default(0),
  },
  (t) => [
    index("calls_tenant_id_idx").on(t.tenantId),
    // Target of the turns (call_id, tenant_id) foreign key.
    unique("calls_id_tenant_id_unique").on(t.id, t.tenantId),
    check("calls_caller_phone_e164", sql`${t.callerPhone} ~ '^\\+[1-9][0-9]{7,14}$'`),
    check("calls_transfer_to_last4", sql`${t.transferToLast4} ~ '^[0-9]{4}$'`),
    check("calls_failure_stage", sql`${t.failureStage} in ('asr', 'tts', 'llm')`),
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
    // Latency model timestamps, CONTRIBUTING.md section 3.
    tSpeechEnd: timestamptz("t_speech_end"),
    tAsrFinal: timestamptz("t_asr_final"),
    tLlmFirstToken: timestamptz("t_llm_first_token"),
    tTtsFirstByte: timestamptz("t_tts_first_byte"),
    tPlaybackStart: timestamptz("t_playback_start"),
    latencyDetails: jsonb("latency_details").$type<TurnLatencyDetails>(),
    // Barge-in: caller speech onset during playback, and when playback.stop was sent.
    // First and last tool round of an agent turn (M2).
    tToolStart: timestamptz("t_tool_start"),
    tToolEnd: timestamptz("t_tool_end"),
    fillerSpoken: boolean("filler_spoken").notNull().default(false),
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

export const bookings = pgTable(
  "bookings",
  {
    id: uuid("id").primaryKey().default(sql`gen_random_uuid()`),
    tenantId: uuid("tenant_id")
      .notNull()
      .references(() => tenants.id),
    /** The call that made the booking, if any. */
    callId: uuid("call_id"),
    customerName: text("customer_name").notNull(),
    /** E.164, for example +13175550100. */
    customerPhone: text("customer_phone").notNull(),
    service: text("service").notNull(),
    startAt: timestamptz("start_at").notNull(),
    endAt: timestamptz("end_at").notNull(),
    status: bookingStatus("status").notNull().default("confirmed"),
    /** call id + service + start, so a retried request cannot book twice. */
    idempotencyKey: text("idempotency_key").notNull(),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
  },
  (t) => [
    index("bookings_tenant_id_idx").on(t.tenantId),
    index("bookings_start_at_idx").on(t.startAt),
    uniqueIndex("bookings_tenant_id_idempotency_key_unique").on(t.tenantId, t.idempotencyKey),
    // Target of the sms_messages (booking_id, tenant_id) foreign key.
    unique("bookings_id_tenant_id_unique").on(t.id, t.tenantId),
    foreignKey({
      name: "bookings_call_id_tenant_id_calls_fk",
      columns: [t.callId, t.tenantId],
      foreignColumns: [calls.id, calls.tenantId],
    }),
    check("bookings_end_after_start", sql`${t.endAt} > ${t.startAt}`),
    check("bookings_phone_e164", sql`${t.customerPhone} ~ '^\\+[1-9][0-9]{7,14}$'`),
    // Double booking is also prevented by an exclusion constraint
    // (bookings_no_overlap) added in raw SQL in migration 0004; drizzle-kit
    // cannot express EXCLUDE constraints.
  ],
);

export const smsMessages = pgTable(
  "sms_messages",
  {
    id: uuid("id").primaryKey().default(sql`gen_random_uuid()`),
    tenantId: uuid("tenant_id")
      .notNull()
      .references(() => tenants.id),
    bookingId: uuid("booking_id").notNull(),
    /** E.164. */
    toPhone: text("to_phone").notNull(),
    body: text("body").notNull(),
    status: smsStatus("status").notNull(),
    /** fake or twilio. */
    provider: text("provider").notNull(),
    providerMessageId: text("provider_message_id"),
    error: text("error"),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
  },
  (t) => [
    index("sms_messages_tenant_id_idx").on(t.tenantId),
    index("sms_messages_booking_id_idx").on(t.bookingId),
    foreignKey({
      name: "sms_messages_booking_id_tenant_id_bookings_fk",
      columns: [t.bookingId, t.tenantId],
      foreignColumns: [bookings.id, bookings.tenantId],
    }),
  ],
);

export const recordingStorage = pgEnum("recording_storage", ["local", "s3"]);

export const recordings = pgTable(
  "recordings",
  {
    id: uuid("id").primaryKey().default(sql`gen_random_uuid()`),
    tenantId: uuid("tenant_id")
      .notNull()
      .references(() => tenants.id),
    callId: uuid("call_id").notNull().unique(),
    storage: recordingStorage("storage").notNull(),
    storageKey: text("storage_key").notNull(),
    format: text("format").notNull(),
    durationMs: integer("duration_ms").notNull(),
    bytes: integer("bytes").notNull(),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
  },
  (t) => [
    index("recordings_tenant_id_idx").on(t.tenantId),
    foreignKey({
      name: "recordings_call_id_tenant_id_calls_fk",
      columns: [t.callId, t.tenantId],
      foreignColumns: [calls.id, calls.tenantId],
    }).onDelete("cascade"),
  ],
);

// ---- M5: auth, audit, billing (ADR 0010) -----------------------------------

export const userRole = pgEnum("user_role", ["owner", "staff"]);

export const users = pgTable(
  "users",
  {
    id: uuid("id").primaryKey().default(sql`gen_random_uuid()`),
    tenantId: uuid("tenant_id")
      .notNull()
      .references(() => tenants.id),
    /** Stored lowercased; unique across all tenants. */
    email: text("email").notNull().unique(),
    /** scrypt$N$r$p$salt$hash (auth.ts). Never the password. */
    passwordHash: text("password_hash").notNull(),
    role: userRole("role").notNull(),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
  },
  (t) => [
    index("users_tenant_id_idx").on(t.tenantId),
    // Target of the sessions (user_id, tenant_id) foreign key.
    unique("users_id_tenant_id_unique").on(t.id, t.tenantId),
    check("users_email_lowercase", sql`${t.email} = lower(${t.email})`),
  ],
);

export const sessions = pgTable(
  "sessions",
  {
    id: uuid("id").primaryKey().default(sql`gen_random_uuid()`),
    userId: uuid("user_id").notNull(),
    tenantId: uuid("tenant_id")
      .notNull()
      .references(() => tenants.id),
    /** SHA-256 (hex) of the cookie token. The token itself is never stored. */
    tokenHash: text("token_hash").notNull().unique(),
    expiresAt: timestamptz("expires_at").notNull(),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
  },
  (t) => [
    index("sessions_tenant_id_idx").on(t.tenantId),
    foreignKey({
      name: "sessions_user_id_tenant_id_users_fk",
      columns: [t.userId, t.tenantId],
      foreignColumns: [users.id, users.tenantId],
    }).onDelete("cascade"),
  ],
);

/** What an audit row records (ADR 0010). */
export const auditAction = pgEnum("audit_action", [
  "login_success",
  "login_failure",
  "logout",
  "call_view",
  "recording_play",
  "phone_reveal",
  "call_delete",
  "retention_purge",
  "billing_change",
  "call_transfer",
]);

export const auditLog = pgTable(
  "audit_log",
  {
    id: uuid("id").primaryKey().default(sql`gen_random_uuid()`),
    tenantId: uuid("tenant_id")
      .notNull()
      .references(() => tenants.id),
    /** The acting user; null for system actions (retention, webhooks). No FK: rows outlive users. */
    userId: uuid("user_id"),
    action: auditAction("action").notNull(),
    targetType: text("target_type").notNull(),
    targetId: text("target_id"),
    at: timestamptz("at").notNull().defaultNow(),
    /** Counts and codes only, never PII. */
    meta: jsonb("meta").$type<Record<string, unknown>>().notNull().default({}),
  },
  (t) => [index("audit_log_tenant_id_at_idx").on(t.tenantId, t.at)],
);

/** Stripe webhook events already applied, so a redelivery changes nothing. */
export const stripeEvents = pgTable(
  "stripe_events",
  {
    eventId: text("event_id").primaryKey(),
    tenantId: uuid("tenant_id")
      .notNull()
      .references(() => tenants.id),
    type: text("type").notNull(),
    processedAt: timestamptz("processed_at").notNull().defaultNow(),
    /** The event's own `created` time from Stripe (M6), for ordering. */
    eventCreatedAt: timestamptz("event_created_at"),
  },
  (t) => [index("stripe_events_tenant_id_idx").on(t.tenantId)],
);

/**
 * Failed logins by SHA-256 of the lowercased email, for the login rate limit.
 * Not tenant-owned: a failure for an unknown email has no tenant.
 */
export const loginFailures = pgTable(
  "login_failures",
  {
    id: uuid("id").primaryKey().default(sql`gen_random_uuid()`),
    emailHash: text("email_hash").notNull(),
    at: timestamptz("at").notNull().defaultNow(),
  },
  (t) => [index("login_failures_email_hash_at_idx").on(t.emailHash, t.at)],
);

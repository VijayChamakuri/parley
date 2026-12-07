# AGENTS.md

This is the guide for coding agents (Claude Code, Codex, Cursor and others) working on Parley; CLAUDE.md imports it, so read the Standing rules section (9) before changing anything.

## 1. What Parley is

**Problem.** Small service businesses lose money on missed calls. Existing voice agents are hard to evaluate: nobody can say how fast they answer, how they handle interruptions, or whether a prompt change made calls worse.

**Product.** Parley is a real-time, multi-tenant AI voice receptionist for small service businesses (barbershop, HVAC, restaurant, apartment leasing). It answers calls with sub-second turn latency, handles interruptions (barge-in), books appointments, and ships with a call simulator that scores every change.

**Users.** 1 to 3 real pilot businesses and their callers. Pilots stay out of health data.

## 2. Target architecture (the blueprint)

This section is the target, not a description of today. Section 5 (Current state) says what exists. When code and this blueprint disagree, the code is the current state.

The as-built diagram and the blueprint differences are in [docs/architecture.md](docs/architecture.md); unbuilt items are recorded in [ADR 0013](docs/adr/0013-unbuilt-blueprint-items.md).

### Components

- **Caller:** phone (PSTN) or browser.
- **Telephony:** Twilio Media Streams first (8 kHz mu-law over WebSocket); LiveKit SIP as a later option. The browser demo sends mic audio over WebSocket.
- **Media gateway** (TypeScript, `apps/gateway`): one session per call, WebSocket transport, backpressure, and a per-call state machine: `listening`, `thinking`, `speaking`, `interrupted`, `ended`.
- **Voice pipeline** (inside the gateway):
  - VAD and end-of-turn detection.
  - Streaming ASR: Deepgram first; faster-whisper as a local option.
  - LLM through Parley's own small router: Anthropic first; streaming tokens, tool calls, cancellation with `AbortController`.
  - Streaming TTS: Deepgram Aura by default since ADR 0007, Cartesia as an option; ElevenLabs or Piper later. TTS starts on the first complete sentence.
- **Provider interfaces:** ASR, LLM, TTS, SMS and calendar each sit behind a TypeScript interface with a deterministic fake implementation. Fakes are the default, so tests and CI cost $0.
- **Tools:** calendar booking, SMS confirmation, CRM write, warm transfer to a human, voicemail fallback.
- **Postgres** (`packages/db`, Drizzle ORM): tenants, calls, turns, bookings, audit log. Every tenant-owned row carries `tenant_id`. Row-level security arrives in M5.
- **Recordings:** S3-compatible storage with a per-tenant retention policy.
- **Dashboard** (Next.js, `apps/web`): onboarding, call list, transcript with audio, outcomes, bookings, later Stripe billing.
- **Simulator** (Python, `sim/`): LLM-driven synthetic callers with personas, accents and background noise, run against the gateway. Scenario pass rate is the eval.
- **Metrics:** OpenTelemetry spans per turn; a per-turn latency waterfall stored for every call.

### Data flow

| From      | To         | What                         |
| --------- | ---------- | ---------------------------- |
| Caller    | Telephony  | voice                        |
| Telephony | Gateway    | audio frames                 |
| Gateway   | Pipeline   | audio frames, control events |
| Pipeline  | Tools      | tool calls                   |
| Pipeline  | Postgres   | turns                        |
| Gateway   | Recordings | call audio                   |
| Postgres  | Dashboard  | calls, turns, bookings       |
| Simulator | Gateway    | test calls                   |
| Pipeline  | Metrics    | spans and timings            |

### Turn lifecycle

1. **Audio in:** frames stream to the gateway.
2. **Detect speech:** VAD and end-of-turn decide the caller finished; partial transcripts stream meanwhile.
3. **Think:** the LLM streams tokens; tool calls run while the agent keeps the caller informed.
4. **Speak:** TTS streams the first sentence as soon as it exists.
5. **Barge-in:** caller speech during playback stops playback, aborts the in-flight LLM request and cancels TTS; the turn is marked interrupted.
6. **Record:** every turn stores text and timestamps; audio goes to storage.
7. **Score:** the simulator replays scenarios; pass rate and p95 latency are charted.

## 3. Latency model (definitions every measurement uses)

Per-turn timestamps, all stored with millisecond precision:

- `t_speech_end`: the caller stopped speaking.
- `t_asr_final`: the final transcript for the turn arrived.
- `t_llm_first_token`: the first LLM token arrived.
- `t_tts_first_byte`: the first TTS audio byte arrived.
- `t_playback_start`: the first agent audio byte was sent to the caller.

Definitions:

- **Turn latency** = `t_playback_start - t_speech_end` (caller stops speaking to first agent audio byte sent).
- **Barge-in latency** = caller speech onset during playback to playback stopped.
- **Waterfall stages:** ASR finalization, LLM first token, TTS first byte, transport.

Goals (targets, not results): p50 under [800] ms and p95 under [1500] ms turn latency; barge-in under [200] ms. Brackets mean not measured yet.

The TypeScript type for these fields is `TurnTimings` in `packages/shared`. The `turns` table in `packages/db` stores the same five fields as nullable `timestamptz(3)` columns.

## 4. Quality bar

- Per-stage latency budgets are enforced in tests. Cancellation and backpressure are tested under packet loss and slow TTS.
- E2E tests drive simulated calls in CI. Tenant-isolation tests attempt cross-tenant reads and must fail.
- Webhooks are idempotent. Reconnects are handled. Deploys drain gracefully.
- Secrets live only in env vars. Data is encrypted at rest. There is an audit log and a documented retention policy.
- `BENCHMARKS.md` reports only numbers backed by committed raw JSON in `results/` plus the exact command that produced them.

## 5. Current state

Every PR updates this section. Last updated by the architecture docs pass (docs/architecture.md, ADR 0013).

M0 (foundation), M1 (browser voice loop), M2 (tools and dashboard), M3 (local phone media), M4 (simulator and benchmarks), the M4.5 rounds and M5 (multi-tenant and compliance) are merged. M6 (pilot hardening), the last roadmap milestone, is merged too.

- **M1 voice loop** in the browser at `/talk`: mic to the gateway, streaming ASR, LLM, streaming TTS back, end-of-turn detection, confirmed-word barge-in, a per-turn latency overlay, and the five timestamps stored per agent turn.
- **M2 tools:** the agent can check availability, book an appointment and text a confirmation through tools.
- **M2 dashboard:** `/calls`, `/calls/CALL_ID` and `/bookings` show calls, transcripts, outcomes, bookings and texts.

- **M3 phone media.** `/twilio/voice` authenticates the webhook and issues a short-lived stream token. `/twilio/media` accepts 8 kHz mu-law, plays the recording disclosure before allowing interruption, and shares the browser's voice pipeline, tools and call store. Phone playback uses Twilio marks, barge-in sends clear, and the stream closes by `MAX_CALL_SECONDS` (default 300). Requests with a Cloudflare connecting-IP header can reach the two Twilio routes.
- **M3 recordings.** migration `0005` adds a unique provider CallSid, a nullable E.164 caller number and a tenant-scoped recording row per call. The stereo 8 kHz WAV stores caller on the left and agent on the right. Local files under `data/recordings` are the default, with S3 opt-in. The loopback dashboard displays the caller's last four digits and serves the demo tenant's audio from the call page. Recording failure marks the call failed.
- **M3 local verification.** `pnpm phone:sim` streams a synthetic speech fixture and acknowledges playback marks. It can use fake or real voice providers. `pnpm measure:m1 --channel browser|phone|all` filters timings (default all), and `pnpm measure:m3` writes the phone results. The optional webhook relink and quick tunnel require a paid Twilio account for a real call. See ADR 0004.

- **M4 simulator.** Python replays the twenty scripted scenarios in `sim/scenarios` as 8 kHz mu-law over local Media Streams. The schema is shared through Zod and exported JSON Schema. Caller clips are checked in, and the simulator mixes white, pink, and babble backgrounds at runtime. It records frame, mark, clear, and caller turn events.
- **M4 scoring.** Simulator calls use the `sim` channel and isolated copies of the demo tenant's business settings. The fake ASR uses the scripted lines and the fake LLM calls the actual tools. `pnpm bench:report` scores the persisted outcome, bookings, turn limits, and scenario checks. CI uploads the fake run and score JSON. `pnpm bench:md` uses committed real reports to generate the public table and local SVGs.
- **M4 real-mode follow-up.** The scorer recognizes alternate-slot questions with a concrete day or time. Availability returns an explicit result for a requested start. Deepgram holds likely incomplete scheduling and contact fragments across pauses. Agent turns that finish without a spoken reply record a provider error.
- **M4.5 latency round.** ADR 0006 adds per-turn timestamps for the turn decision, model dispatch, first text and TTS release, plus separate tool model and execution times. Benchmark reports group latency by tool usage. Deepgram uses the shorter acoustic endpoint with the continuation guard, and TTS can start on the first substantial clause. Cartesia opens at call start and Anthropic's client is shared across calls. Real-mode verification is pending the owner's real-04 run.
- **Deepgram Aura voice (ADR 0007).** The month's Cartesia credits are used up, so real mode now speaks with Deepgram Aura (`TTS_PROVIDER=deepgram`, default voice `aura-2-thalia-en`), paid from existing Deepgram credits. Cartesia stays available with `TTS_PROVIDER=cartesia`. Each call records its TTS name and model, and benchmark reports and `BENCHMARKS.md` name each run's TTS. Aura runs are a new baseline: their TTS stage is not comparable with real-02 or real-03 (Cartesia).
- **Latency round 2 (ADR 0008).** Vijay approved this before M5. The diagnosis of real-04's two failures led to simulator fixes. 15-pause-time's inserted pause had split "Friday", so pauses now go inside a silent run. 19-babble-noise's background voice recited a competing phone number, so babble now uses only lines without digits. The prompt also says to ask for a missing day. With `TEMPLATED_AVAILABILITY` (default true), the gateway speaks a templated answer for an unambiguous availability result, or for a booking whose confirmation text was sent, and skips the next model round. Each Anthropic request also caches the conversation with a breakpoint on its last message. Turns record their answer path and per-request token usage. Benchmark reports add turn latency by path and the cache hit rate. real-06 is the real run that verifies it.
- **Real-run variance (ADR 0009).** Before real-06, an audit of all 40 real-04 and real-05 calls sorted each failure and near miss into classes. ADR 0009 has the table.
  - **Prompt:** the booking procedure now says:
    - a name and number after an offered time is acceptance;
    - never re-ask for given details;
    - never choose a day or time, or offer a day without a time;
    - speak only times from tool results.
  - **Closed days:** `check_availability` returns the next open date with its closest starts, and a template offers one concrete time there.
  - **Templates:** they ask only for the missing name or number, say "that time" when the turn already named it, and play 300 ms after the filler's audio, with the silence queued as frames.
  - **Answer timing:** the answer gets its own ordered TTS segment, so `t_answer_audio` marks its first audio.
  - **Offers:** `offered_starts` records the tool-backed times the agent spoke; the scorer uses it, falling back to wording for older calls.
  - **Barge-in:** it accepts words that start up to 250 ms before playback, and records the stage it interrupted.
  - **ASR:** `LOG_ASR_SEGMENTS` logs ASR segments, and the stream warns when a word is lost between finals.
  - **Reports:** time to answer, overall and by path.
  - **Temperature:** `LLM_TEMPERATURE` was not added. The SDK's API version rejects sampling parameters on every model.
- **ASR word recovery and bench date (ADR 0009 amendment).** A real check of 15-pause-time showed Deepgram dropping "ten" from the final after a pause, though the interim had it.
  - **Recovery:** with `ASR_INTERIM_RECOVERY` (default true), up to 3 interim words between the previous final and the new final's first word go back in front of the final. More than 3 are left out, with a warning.
  - **Detector:** it checks that window, and counts each run of digits as one token.
  - **Bench date:** `PARLEY_CALENDAR_DATE` pins the date that tools and the system context see, and is allowed only with `PARLEY_BENCH=true`.
  - **Defaults and `pnpm bench`:** `pnpm bench`, `pnpm phone:sim` and `parley-sim run` pin Wednesday 2026-12-09 by default. `pnpm bench` starts a bench gateway, replays and scores the scenarios.
  - **Prompt:** a named day that is today or closed is checked rather than questioned, and a time on the next open day is offered in the same reply.
- **real-06, the best task-success run.** Run at `22df5f4` with the date pinned to 2026-12-09 for the bench, it passed 20/20, with turn latency p50 2256 ms and p95 2969 ms (n = 42). A 9-call check before it passed 9/9, and interim recovery fired in 15-pause-time. See [BENCHMARKS.md](BENCHMARKS.md) and the ADR 0009 outcome section.
- **M5 multi-tenant and compliance (ADR 0010).**
  - **Auth:** dashboard logins with scrypt passwords and server-side sessions (only the token's SHA-256 is stored), an httpOnly SameSite=Lax cookie (Secure in production), 12 h. Login is limited to 5 failures per email per 15 minutes. The Next.js proxy sends requests without a session cookie to `/login` (401 for `/api`); every page and route handler checks the session in Postgres itself. Roles are owner and staff. `pnpm user:create` reads the password from stdin; the seed creates the demo owner only when `DEMO_OWNER_PASSWORD` is set.
  - **Row-level security:** the gateway and web connect as `parley_app` (`DATABASE_URL_APP`), which cannot bypass RLS. Every tenant table forces a policy on `app.tenant_id`, set per transaction by `withTenant` / `withTenantSql`; with no tenant set, every tenant table returns zero rows. Login and inbound phone routing use two SECURITY DEFINER lookups. Migrations, the seed and operator CLIs keep `DATABASE_URL`.
  - **Isolation tests:** `packages/db/test/isolation.test.ts`, generated from `TENANT_TABLES`, run as `parley_app` in CI: SELECT, UPDATE, DELETE and INSERT across tenants, no-tenant reads, and a guard that fails if a `tenant_id` table lacks forced RLS. A web test shows another tenant's call, recording and booking are a 404.
  - **Tenant per call:** a phone call belongs to the tenant that owns the dialled number (`tenants.phone_number`), signed into the stream token; unknown numbers and the browser demo use the demo tenant; simulator calls keep isolated tenants.
  - **PII:** `redactPii` (cards with Luhn, SSNs, emails, phones keeping the last 4) masks gateway logs; stored turn text masks cards and SSNs only. The dashboard masks phones in lists and API responses; owners can reveal a caller's number on the call page, which is audited.
  - **Audit log:** login success and failure, logout, call view, recording play, phone reveal, call delete, retention purge and billing changes. The app role can only insert and read it. Owners see it at `/audit`.
  - **Retention:** `tenants.retention_days` (default 30). `pnpm retention:run [--dry-run]` deletes older calls with their turns, recordings (rows and files) and texts, and ended bookings; owners can delete one call after a confirm step. See `docs/retention.md`.
  - **Consent:** `tenants.disclosure_text` plays before the greeting on every phone call; no caller audio reaches ASR or the recording before it starts; `calls.disclosed_at` records when it finished. See `docs/consent.md`.
  - **Billing:** a `BillingProvider` with a fake (default) and Stripe in test mode only (`sk_test_` keys; anything else is refused at startup). Owners see the plan, a checkout link for pro and call minutes per month at `/billing`. The webhook verifies the signature, applies each event once and is audited. Usage is not reported to Stripe.
  - **Env fix:** an empty `PARLEY_CALENDAR_DATE=` or `TWILIO_STREAM_TOKEN_SECRET=` counts as unset in `pnpm bench` and the config.
- **M6 pilot hardening (ADR 0011).**
  - **Warm transfer:** the `transfer_to_human` tool (phone calls only) says one line, then hands the live call to `tenants.transfer_phone` through `TelephonyControl`. The fake, the default, records the transfer. The Twilio implementation updates the call with `<Dial>` and a signed one-line whisper; it is unit-tested with an injected fetch only. The call row gets outcome `transferred` and the target's last four digits, and a `call_transfer` audit row is written. With no number, the caller is offered voicemail.
  - **Voicemail:** happens on request (`leave_voicemail`), with no transfer number, over capacity, while draining, or after an unrecoverable provider failure. The disclosure plays first. The caller channel is recorded for up to `VOICEMAIL_MAX_SECONDS` and transcribed by the configured ASR. It is stored as the recording plus one caller turn, masked as in M5, with outcome `voicemail` and `voicemail_reason`. `/calls` has a voicemail filter; retention and delete cover voicemails.
  - **Failures:**
    - An ASR drop reconnects once with backoff and replays the caller audio since the last final.
    - A TTS drop retries once if nothing was heard, and never repeats a half-heard reply.
    - An LLM error or `LLM_TIMEOUT_MS` gets a fallback line instead of silence, then voicemail on a phone call.
    - Each failure is logged with call id and stage, and counted on the call row (`failure_stage`, `failure_count`).
  - **Drain:** the first SIGTERM or SIGINT puts `/readyz` at 503 `draining: true`, sends new phone calls to voicemail and refuses new browser sessions. Active calls get `DRAIN_TIMEOUT_MS`, then the goodbye line; rows and recordings are written, and the process exits 0. A second signal exits at once.
  - **Capacity:** `MAX_CONCURRENT_CALLS` (default 20, a safety cap); phone calls over it go to voicemail and are counted, and browser sessions are refused. `pnpm load` steps synthetic phone callers up against a bench gateway with fake providers and writes `results/m6-load-RUN_ID.json`. Capacity is judged by the thresholds in ADR 0011. `BENCHMARKS.md` shows a capacity placeholder until a load report is committed.
  - **Observability:** with `OTEL_ENABLED=true` the gateway exports OpenTelemetry spans (call, turn and stage children) and metrics, with no PII. `pnpm obs:up` starts the `observability` compose profile (collector, Prometheus, Tempo, Grafana with a provisioned dashboard) on the reserved ports.
  - **Status page:** `/status` is a public local page with gateway readiness, draining, active calls and the dates of the last committed bench and load reports.
  - **M5 leftovers:**
    - Calls to a number no tenant owns are rejected, except on a bench gateway or the local simulator token path.
    - `/talk` sessions run as the signed-in user's tenant via a token signed with `TALK_TOKEN_SECRET`.
    - The login rate limit is atomic.
    - Stripe events older than the last applied one are ignored.
    - `pnpm bench` stops at once on a taken run id.
    - The goodbye test uses a 2 s call.
    - `RETENTION_SCHEDULE=true` runs retention daily in the gateway under a Postgres advisory lock.
- **load-m6, the committed capacity result.** Vijay's `pnpm load` run at `a48b5cd` on Apple M2 (8 cores, 8 GB) reached a capacity of 150 concurrent calls with fake providers: the 200-call step failed on turn latency p95 (936 ms against a 709 ms limit). It measures the gateway alone, not provider rate limits or real telephony. `MAX_CONCURRENT_CALLS` stays 20. See [BENCHMARKS.md](BENCHMARKS.md) and the ADR 0011 outcome section.
- **Latency round 3 (ADR 0012).** Vijay approved this round after M6. The gateway records per-request model timing, end-of-turn reasons, speculative discards and the answer waterfall by path. Flags control early data-tool execution, speculative requests buffered until the endpoint, shorter waits on complete transcripts, warm Aura reconnection, early first-clause release and filler timing. The existing voice model uses configurable effort, thinking and a voice-sized output cap. Real-07 passed 17/20, with time to first audio p50 / p95 of 1,586 / 4,971 ms and time to answer p50 / p95 of 6,263 / 14,194 ms. It has the lowest time to first audio p50 of any published run but failed 3 of 20. See the [ADR 0012 outcome](docs/adr/0012-latency-round-3.md#outcome).
- **Fixes after real-07.** Trailing phone fragments use a longer continuation window, and a late final can supersede the unheard reply to a fragment. The bench clock pins date and local gateway start time for tools and model context. Successful template turns send the answer to TTS without the model’s preliminary text.
- **real-08, the latest and recommended real run.** Run at `53f4b07` with the calendar pinned to 2026-12-09 at 10:00, it passed 20/20, with time to first audio p50 / p95 of 1,891 / 2,910 ms (n = 42; the best p95 of any published run) and time to answer p50 / p95 of 2,454 / 10,226 ms (n = 42; the best median). Barge-in p50 is 1,380 ms (n = 4). Latency round 3 is closed; no further real runs are planned. See [BENCHMARKS.md](BENCHMARKS.md) and the [ADR 0012 outcome after fixes](docs/adr/0012-latency-round-3.md#outcome-after-fixes-real-08).
- **Shared recordings package.** Gateway and web use `@parley/recordings`. The tunnel restricts any request with `cf-connecting-ip` to the two Twilio paths regardless of Host.

**Fake vs real:**

| Piece | Default (fake, $0, used by tests and CI) | Real (opt-in) |
| --- | --- | --- |
| ASR, LLM, TTS | `PARLEY_PROVIDERS=fake`: energy-VAD ASR with scripted lines, scripted LLM (in fake mode the booking demo script, which drives the real tools), tone TTS | `PARLEY_PROVIDERS=real`: Deepgram ASR, Anthropic (model from `ANTHROPIC_MODEL`), and TTS from `TTS_PROVIDER`: Deepgram Aura (default) or Cartesia |
| SMS | `PARLEY_SMS=fake`: nothing is sent; the text is recorded in `sms_messages` | `PARLEY_SMS=twilio`: real, paid texts. Not used yet; needs the owner's written OK |
| Bookings, availability, outcome | always real: Postgres | — |
| Billing | empty `STRIPE_*`: fake provider, checkout is a local page | `STRIPE_SECRET_KEY=sk_test_...`: Stripe test mode only; live keys are refused |
| Warm transfer | `PARLEY_TELEPHONY=fake`: the transfer is recorded only | `PARLEY_TELEPHONY=twilio`: redirects the live call (paid account); never used yet, needs the owner's written OK |
| Telemetry | `OTEL_ENABLED=false`: nothing exported | `OTEL_ENABLED=true`: OTLP to the local collector (`pnpm obs:up`) |

**Auth (M5, M6).** The dashboard requires a login and shows the signed-in user's tenant. Phone calls belong to the tenant that owns the dialled number (unknown numbers are rejected), simulator calls use isolated demo tenants, and browser `/talk` sessions run as the signed-in user's tenant through a signed token. Row-level security enforces the tenant in Postgres, and every query and tool also filters by `tenant_id`.

What exists:

- **Monorepo:** pnpm workspaces (pnpm 10 pinned via `packageManager`, Node 22 or newer), TypeScript strict, Biome for lint and format, Vitest for tests. Python 3.12 with uv, ruff and pytest for `sim/`. MIT license.
- **`packages/shared`:** the only definition of the wire protocol and tool inputs, imported by gateway and browser.
  - `messages.ts`: a Zod discriminated union.
    - Client to server: `ping`, `session.start` (declares `pcm_s16le`, 16000 Hz, mono; nothing else is accepted), `session.end`, `playback.started`.
    - Server to client: `pong`, `session.ready`, `state`, `transcript.partial`, `transcript.final`, `agent.text`, `playback.stop`, `turn.timings`, `tool.call` (a tool ran, with ok or failed), `error`.
    - `turn.timings` carries: the five timestamps, turn latency, waterfall stages, barge-in latency, `endReason`, `eotTrigger`, `bargeInSource`, `toolMs` and `fillerSpoken`.
    - Enums: `EOT_TRIGGERS`, `END_REASONS`, `BARGE_IN_SOURCES`.
  - `audio.ts`: binary frames. Byte 0 is the kind (`0x01` = audio), the rest is PCM s16le; payload at most 250 ms and a whole number of samples.
  - `timings.ts`: `TurnTimings`, `turnLatencyMs`, `waterfallStages`; provider name enums.
  - `business.ts`: `businessConfigSchema` (weekly open intervals, slot length, services with durations), `DEMO_BUSINESS_CONFIG` (Tuesday to Saturday 9 AM to 6 PM, 15-minute slots, haircut 30 min, beard trim 15 min, haircut and beard trim 45 min), `findService`.
  - `tools.ts`: Zod inputs for `check_availability`, `book_appointment`, `send_sms_confirmation`; booking failure reasons; `normalizePhone` (E.164; bare 10-digit numbers are US/Canada).
  - `time.ts`: time-zone helpers on `Intl`, with no date library: `zonedToUtc` (DST-safe), `localDate`, `localTime`, `weekdayOf`, `addDays`, `spokenTime`, `spokenDate`.
- **`packages/db`:** Drizzle schema with seven committed migrations.
  - `0000` to `0003` (M0, M1): `tenants`, `calls`, `turns`; the turn-to-call tenant FK; barge-in timestamps; `calls.providers`; `end_reason`, `eot_trigger` and `barge_in_source` with their CHECKs (`0003`'s is `NOT VALID` for pre-existing rows).
  - `0004` (M2):
    - `tenants.timezone` and `tenants.business_config`;
    - `calls.outcome` (`booked`, `no_booking`, `abandoned`, `error`);
    - `turns.t_tool_start`, `turns.t_tool_end` and `turns.filler_spoken`;
    - `bookings`: composite FK `(call_id, tenant_id)` to calls; unique `(tenant_id, idempotency_key)`; E.164 phone CHECK; `end_at > start_at`; indexes on `tenant_id` and `start_at`; and the hand-added exclusion constraint `bookings_no_overlap` (btree_gist), so confirmed bookings of one tenant cannot overlap;
    - `sms_messages`: composite FK `(booking_id, tenant_id)` to bookings.
  - `0005` (M3): phone caller and unique provider call ID, plus the recordings table.
  - `0006` (M4.5): nullable `turns.latency_details` for the finer benchmark waterfall.
  - `0007` (M5): `users` (email unique and lowercased, scrypt hash, role owner or staff), `sessions` (SHA-256 of the token, expiry), `audit_log`, `stripe_events` (processed webhook ids), `login_failures` (hashed email); `tenants.retention_days` (default 30, at least 1), `disclosure_text` (non-empty), `phone_number` (E.164, unique), `plan`, `stripe_customer_id`, `subscription_status`; `calls.disclosed_at`.
  - `0008` (M5, hand-written): the `parley_app` role, least-privilege grants (`audit_log` and `stripe_events` append-only), forced RLS on every tenant table, and the `parley_login_lookup` and `parley_tenant_for_phone` SECURITY DEFINER functions.
  - `0009` (M6): `calls.outcome` adds `transferred` and `voicemail`; `calls.voicemail_reason`, `transfer_to_last4`, `failure_stage`, `failure_count`; `tenants.transfer_phone` (E.164) and `subscription_event_at`; `stripe_events.event_created_at`; audit action `call_transfer`; and the SECURITY DEFINER `parley_tenant_ids()` for scheduled retention. No new tables.
  - Seed: the demo tenant (`00000000-0000-4000-8000-000000000001`, "Demo Barbershop", America/Indiana/Indianapolis, `DEMO_BUSINESS_CONFIG`). It is idempotent and keeps an existing config. With `DEMO_OWNER_PASSWORD` (12 characters or more) it also creates or resets the owner `owner@demo-barbershop.test`.
  - `@parley/db/tenant`: `withTenant`, `withTenantSql`, `TENANT_TABLES`, the app-role password helper.
  - `@parley/db/dashboard`: tenant-scoped read queries (`listCalls`, `getCallDetail`, `listBookings`, `getBooking`, `getCallerPhone`, `getTenantInfo`), each in `withTenantSql`. Narrow subpaths `@parley/db/client` and `@parley/db/constants` serve the web app.
  - `@parley/db/auth`, `/audit`, `/retention`, `/billing`: passwords and sessions, audit rows, retention and call deletion, billing state and monthly usage.
  - CLIs: `pnpm user:create --tenant TENANT_ID --email EMAIL --role owner|staff` (password on stdin) and `pnpm retention:run [--dry-run]`, both with the owner URL. `pnpm db:migrate` sets the app role's password from `POSTGRES_APP_PASSWORD`.
  - `@parley/db/testing`: throwaway databases for tests, and `createAppTestDatabase` with an owner and an app-role client.
- **`apps/gateway`** (Fastify, `@fastify/websocket`, run from source with `tsx`):
  - HTTP: `GET /healthz`, `GET /readyz` (bodies name `"service":"parley-gateway"`).
  - WebSocket `/v1/session` (`session.ts`): JSON validated with the shared schema; binary frames accepted only after `session.start`, only with kind `0x01`, only within the size limit.
  - **`call-session.ts`**, one per call:
    - **Call row:** creates the `calls` row and loads the tenant's hours and services. If the tenant has none, or loading fails, the call runs without tools.
    - **Turn taking:** ASR, end of turn and TTS on the first complete sentence work as in M1.
    - **Barge-in** (ADR 0002):
      - only on confirmed words: at least `BARGE_IN_MIN_WORDS`, starting after `t_playback_start`;
      - `SpeechStarted` only records a candidate onset;
      - since M2, the candidate counts as `t_barge_in_start` only if it is at most `BARGE_IN_ONSET_WINDOW_MS` (default 1500) before the first confirmed word; otherwise the first-word time is used, and stale candidates are replaced;
      - since ADR 0009, words may start up to 250 ms before playback start; each barge-in records the stage it interrupted (`latency_details.barge_in_stage`).
    - **Held words:** words that do not qualify at an end of turn are answered after the agent finishes.
    - **Superseded turns:** a new end of turn while thinking supersedes the pending answer.
    - **Tool loop** (ADR 0003):
      - up to `MAX_TOOL_ROUNDS` (4) tool rounds per turn, then `tool_choice: none` forces a spoken answer;
      - text from every round is spoken as it streams, with a space kept between rounds;
      - tool errors go back to the LLM as tool results;
      - barge-in during a tool round aborts the LLM; the running tool finishes, its result goes into the history but is not spoken, and the next turn waits for it;
      - a filler line ("One moment, let me check that.") is spoken once if a tool runs `TOOL_FILLER_MS` (default 700) with nothing said. An availability request can start it immediately if the model already used that silence budget;
      - templated answers (ADR 0008 and 0009, `TEMPLATED_AVAILABILITY`): a templated reply replaces the next model round in three cases:
        - a lone `check_availability` with a requested time that is free, or taken with alternatives; for a free time it asks only for the missing name or number, and with both known the model books;
        - a closed day with a next open date;
        - a successful text for a booking this call made.

        The reply goes into the history as the assistant's answer. While a lone availability check runs, the filler waits for the result, and the answer goes to TTS at once: its audio is buffered behind the filler's and plays after 300 ms of queued silence;
      - the answer (a template, or the first model text after the last tool round) gets its own TTS stream; later streams' audio is buffered so streams play in order, and `latency_details.t_answer_audio` marks the answer's first audio.
    - **End reasons:** `completed`, `barge_in` (the only `interrupted = true`), `superseded`, `provider_error`, `call_ended`.
    - **Storage:** a `turns` row per caller and agent turn (with tool timings and the filler flag) and a `turn.timings` message after each agent turn. When the call ends the store sets `calls.outcome` in SQL: `booked` if the call has a confirmed booking, else `error` if it failed, else `abandoned` if the caller never completed a turn, else `no_booking`.
  - **`tools/`:**
    - `availability.ts`: pure slot math from hours, slot length, duration, busy intervals and now.
    - `booking-store.ts`: `PgBookingStore` relies on the idempotency key and the exclusion constraint, mapping `23P01` to `slot_taken`; `MemoryBookingStore` follows the same rules for fast tests.
    - `templated-answers.ts`: the phrasing and conditions for templated answers (ADR 0008, 0009).
    - `offers.ts`: reads spoken times and records `offered_starts`, the tool-backed times the agent offered (ADR 0009).
    - `toolbox.ts`: the three tools. For a closed day, `check_availability` adds `next_open_date`, its spoken day and its closest free starts. Each validates its input with the shared schema and runs scoped to the session's tenant. Idempotency key: `call_id:service:start`. Failures come back as results: `slot_taken`, `outside_hours`, `invalid_phone`, `unknown_service`, `in_the_past`, `booking_not_found`. SMS is sent at most once per booking.
  - **`providers/`:**
    - `types.ts`: interfaces. The LLM streams one round of events (text, `tool_use_start`, `tool_use`, `end` with the full assistant message). `LlmMessage.providerContent` carries raw provider blocks back unchanged.
    - `fake.ts`: deterministic fakes. The fake LLM has a scripted tool mode and `bookingDemoScript` for fake mode.
    - `deepgram.ts`, `anthropic.ts`, `deepgram-tts.ts` (Aura, the default voice), `cartesia.ts`: the real providers. Both TTS providers open their socket at call start, reconnect on the next send after a close, ignore events from a replaced socket, and fail only the turns in flight on a lost one. `buildAnthropicParams` puts `cache_control` on the stable system block, the last tool and the last message (ADR 0008), keeps per-turn date and time in an uncached system block, and maps tool results. Each request's token usage, including cache reads, is stored in `latency_details.llm_usage`.
    - `sms/`: `FakeSms`, and `TwilioSms` (REST with `fetch`, never used in tests).
    - `router.ts`: picks voice providers and SMS from config.
  - **`prompt.ts`:** `buildSystemPrompt(tenant)` covers services, hours, the booking procedure (check, ask for name and mobile, book, text, read back) and speaking rules. `buildSystemContext` adds the current local date, weekday and time. `DEMO_SYSTEM_PROMPT` stays for sessions without tools.
  - **Config (Zod):**
    - `DATABASE_URL_APP` (required): the app role, which RLS applies to. The gateway does not read `DATABASE_URL`.
    - `PARLEY_PROVIDERS=real` requires `ANTHROPIC_API_KEY`, `ANTHROPIC_MODEL` and `DEEPGRAM_API_KEY`, plus `CARTESIA_API_KEY` and `CARTESIA_VOICE_ID` when `TTS_PROVIDER=cartesia`; `PARLEY_SMS=twilio` requires `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN` and `TWILIO_PHONE_NUMBER`. Both fail fast, naming each missing variable, never values.
    - Tunables: `END_OF_TURN_SILENCE_MS`, `BARGE_IN_MIN_WORDS`, `BARGE_IN_ONSET_WINDOW_MS`, `TOOL_FILLER_MS`, `TEMPLATED_AVAILABILITY` (default true).
    - Diagnostics: `LOG_ASR_SEGMENTS` (default false) logs every Deepgram result with its words and timings; it logs caller words, so use it only locally or with synthetic callers.
    - ASR: `ASR_INTERIM_RECOVERY` (default true) puts back up to 3 interim words a Deepgram final dropped before its first word.
    - Bench: `PARLEY_BENCH` (default false) marks a local benchmark gateway. `PARLEY_CALENDAR_DATE` (YYYY-MM-DD) pins the date that tools and the system context see, and is refused at startup without `PARLEY_BENCH=true`. Local simulator calls can pin a date per call only on a bench gateway. `/readyz` reports `bench`, `calendar_date` and, for a benchmark gateway, `calendar_time`. The pinned clock advances with elapsed gateway time from `PARLEY_CALENDAR_TIME` (default 10:00 in the tenant’s zone).
    - Optional: `ANTHROPIC_EFFORT`, `DEEPGRAM_MODEL`, `TTS_PROVIDER` (default `deepgram`), `DEEPGRAM_TTS_MODEL` (default `aura-2-thalia-en`), `CARTESIA_MODEL`.
    - M6:
      - `MAX_CONCURRENT_CALLS` (20), `DRAIN_TIMEOUT_MS` (30000), `VOICEMAIL_MAX_SECONDS` (120), `LLM_TIMEOUT_MS` (10000);
      - `RETENTION_SCHEDULE` (false), `PARLEY_TELEPHONY` (fake);
      - `TALK_TOKEN_SECRET` (shared with web);
      - `OTEL_ENABLED` (false), `OTEL_EXPORTER_OTLP_ENDPOINT` (`http://127.0.0.1:14318`), `OTEL_SERVICE_NAME`.
    - `/readyz` adds `draining`, `active_calls` and `max_concurrent_calls`. A bench gateway also serves `/internal/runtime` (event-loop lag, CPU, memory) for the load test.
  - **Logging:** Pino with redaction of secrets and PII (cards, SSNs, emails, phones keeping the last 4). Tool calls are logged by name and ok, never inputs. No transcript text at info, except the opt-in `LOG_ASR_SEGMENTS`. The Deepgram stream warns with word counts when a word in an interim result is missing from every final, and logs "asr recovered words" with a count when it puts interim words back.
  - **`pnpm measure:m1`:**
    - As in M1, plus per-turn `t_tool_start`, `t_tool_end`, `tool_ms` and `filler_spoken`, and summary `tool_ms` and `filler_spoken_turns`.
    - M1 definitions are unchanged; tool time is reported beside the waterfall, not in it.
    - It still works on M1 rows.
- **`apps/web`** (Next.js App Router, React, Tailwind, 127.0.0.1:3100):
  - Every page except `/login` requires a session (`proxy.ts`, then `lib/session.ts` or `lib/auth.ts` in each page and route handler). Queries use `DATABASE_URL_APP` and the session's tenant.
  - `/login`, `POST /logout`; `/audit` and `/billing` (owners only; staff get a 404); `/calls/CALL_ID/delete` (owners, confirm step).
  - API: `/api/calls/CALL_ID`, `/api/calls/CALL_ID/phone` (owners, audited reveal), `/api/bookings/BOOKING_ID`, `/api/recordings/CALL_ID` (audited play), `/api/stripe/webhook` (signature, no session). Another tenant's row is a 404.
  - Env: `STRIPE_SECRET_KEY` (empty, or `sk_test_` only), `STRIPE_WEBHOOK_SECRET`, `STRIPE_PRICE_ID_PRO`.
  - `/status` (public, M6): gateway readiness, draining, active calls, last committed bench and load report dates. `/api/talk-token` signs the `/talk` session's tenant with `TALK_TOKEN_SECRET`.
  - `/`: gateway status.
  - `/talk`: the M1 voice demo, plus each tool call listed under the agent's line, and tool time and filler in the latency overlay.
  - `/calls`: started time (tenant time zone), channel, duration, turn count, outcome.
  - `/calls/CALL_ID`: transcript with interruption and end-reason marks, per-turn latency, tool time, barge-in latency, the call's bookings and texts. Fake texts are labelled "not actually sent".
  - `/bookings`: upcoming (soonest first) and past (latest first) with status.
  - Navigation links and a log-out button on every page. Dashboard pages are dynamic server components reading through `@parley/db/dashboard` for the signed-in tenant. Phones are masked in lists (`•••• 0100`); transcripts and texts show through `redactPii`. `lib/format.ts` holds the display helpers.
- **`sim/`:** `parley-sim run` replays the scripted corpus. The Python client writes events, and the TypeScript scorer reads Postgres. `parley-sim --version` and `parley-sim health` remain available.
- **`infra/docker-compose.yml`:** compose project `parley`; `postgres:17` on 127.0.0.1:5433.
- **CI:**
  - Node job: frozen install, Biome, typecheck, migrate (creating `parley_app` with `POSTGRES_APP_PASSWORD`), seed, the tenant isolation tests as a named step, Vitest against a `postgres:17` service, and `pnpm retention:run --dry-run`.
  - Node also runs all scenarios against a fake gateway and scores them. It then runs a tiny `pnpm load --steps 1,2 --turns 2` and uploads the three JSON files; CI never commits numbers.
  - Python job: uv sync, ruff, pytest.
  - Every action is pinned to a release commit SHA. `PARLEY_PROVIDERS=fake`, no secrets.
  - The gateway's Vitest config forces `PARLEY_PROVIDERS=fake` and `PARLEY_SMS=fake` and strips provider and Twilio keys, so tests can never call a paid API or send a text.
- **Tests:** CI uses fake providers. The counts below describe the M2 baseline. Later tests cover phone media and recording, scenario formats, audio processing, scoring, and report generation.
  - **shared, 70:** messages, audio frames, waterfall, business config, tool inputs and their JSON Schema, phone normalization, time zones across both DST changes.
  - **db, 18:** migrations, seed (with config), tenant FKs, the end-reason and barge-in CHECKs, `0003` over existing rows, and bookings:
    - overlap rejected by the exclusion constraint; back-to-back, cancelled and other-tenant bookings allowed;
    - idempotency key, E.164 and end-after-start checks;
    - cross-tenant call links rejected.

    Dashboard queries: tenant filter, ordering, durations, transcript timings, malformed ids.
  - **gateway, 143.** M1: state machine, timestamps, barge-in, end of turn, speech while thinking, backpressure, WebSocket rules, config, store, measurement. M2:
    - the onset window, both paths;
    - `cache_control` on the system prompt and tools;
    - tool-result mapping;
    - availability: hours, slot length, duration, bookings, closed days, past times, DST;
    - `book_appointment` against real Postgres: success, same key returns the same booking, `slot_taken` from the exclusion constraint, outside hours, invalid phone, unknown service, in the past;
    - tenant scoping;
    - SMS recording, failure and no double send; Twilio config and request shape with an injected `fetch`;
    - a full booking call against real Postgres: outcome `booked`, one booking, one SMS;
    - outcomes `abandoned`, `no_booking` and `error`;
    - barge-in during a tool round;
    - filler when slow, not when fast;
    - the 4-round cap;
    - tool errors as results;
    - measurement of tool time.
  - **web, 8:** worklet resampling, dashboard formatting (time zone, durations, outcome labels, end-reason notes).
  - **sim, 7.**
- **Docs:** `docs/adr/0001-stack.md`, `docs/adr/0002-voice-loop.md`, `docs/adr/0003-tools-and-bookings.md` (tools, idempotency and exclusion constraint, SMS fake by default, filler line, prompt caching, outcome, dashboard), ADRs 0004 to 0011 (phone line, simulator and benchmarks, latency round, Deepgram Aura, latency round 2, real-run variance, tenancy and compliance, pilot hardening), `docs/retention.md`, `docs/consent.md`, `results/README.md`.
- **`infra/`:** compose project `parley`. Postgres always; the `observability` profile (`pnpm obs:up` / `pnpm obs:down`) adds the OTel collector (14317, 14318), Prometheus (9091), Tempo (3201) and Grafana (3300), images pinned by digest, configs in `infra/observability/`.

How to use it:

- **Log in first** (M5): set `DEMO_OWNER_PASSWORD` (12 characters or more) in `.env` and run `pnpm db:seed`, or run `pnpm user:create`; then log in at `http://localhost:3100/login`.
- **Fake mode** (default, $0): `pnpm dev`, open `http://localhost:3100/talk`, press Start, and say three things with a pause after each. The fake ASR "hears" a caller asking for a haircut on Saturday at 10, then giving a name and number, then saying goodbye. The fake agent checks availability, books, texts (recorded only) and reads the booking back. Then open `/calls` and `/bookings`. A second call asking for the same slot is told it is taken.
- **Real mode** (paid): set `PARLEY_PROVIDERS=real` and the five provider variables in `.env`, restart `pnpm dev`, and talk at `/talk` with headphones; ask for an appointment in your own words. Texts stay fake unless `PARLEY_SMS=twilio`, which needs the owner's written OK. `pnpm measure:m1` writes a results file from stored real-mode turns.

Known limits:

- Real-provider runs use explicit opt-in and the owner’s approval for API usage. The M3 acceptance path is a simulated phone stream. Real PSTN calls and Fly.io deployment are out of scope. Real calls need a paid Twilio account. Section 7 stays placeholders until raw results JSON is committed.
- **Caching:** Anthropic only caches prompt prefixes above a model-specific minimum length; a short prompt plus tools may not reach it. Each request's usage, including cache reads, is stored in `latency_details.llm_usage` (ADR 0008).
- **Sampling:** the SDK sends API version `2026-10-21`, which rejects `temperature`, `top_p` and `top_k` on every model, so requests use the default sampling (ADR 0009).
- **Lost ASR words:** a word Deepgram never shows in an interim cannot be recovered. A word an interim had between two finals is put back, up to 3 words; otherwise the gateway logs a count (ADR 0009).
- **Pinned bench date:** fake and real simulator runs pin 2026-12-09 by default, so their gateway needs `PARLEY_BENCH=true` (`pnpm bench` sets it), or pass `--calendar-date today`.
- **What `t_playback_start` covers:** the gateway sending the first agent frame (section 3). It excludes network transit and the 80 ms browser jitter buffer. On a filler turn it is the filler's first frame.
- **Tool time** falls inside the waterfall's llm or tts stage; `tool_ms` is reported beside it.
- **No cancel or reschedule tools;** the agent says the shop will help. No booking edits in the dashboard (read-only).
- **Phone numbers:** bare 10-digit numbers are assumed to be US/Canada.
- **Barge-in speed:** barge-in waits for `BARGE_IN_MIN_WORDS` confirmed words, so a real interruption stops playback roughly 0.3 to 0.5 s later than an onset-based one. The measured latency starts at the (windowed) speech onset. Background talk with clear words can still interrupt.
- **Held answers** have turn latency that includes waiting for the previous agent turn.
- **End-of-turn timing.** Deepgram uses 300 ms acoustic endpointing by default. An incomplete scheduling fragment gets a 1.3-second continuation window. Trailing phone fragments use `PHONE_CONTINUATION_MS` (default 2500). The heuristic can still miss a pause after an apparently complete thought.
- **Echo:** echo cancellation is requested from the browser; without headphones the agent can interrupt itself, more so in fake mode.
- **Reconnects (M6):** an ASR drop reconnects once and replays up to 10 s of caller audio; a second drop within 5 s, or a fourth, ends in the fallback line. A TTS drop after part of a reply played stops that reply. A fixed line that TTS cannot speak hangs up the call.
- **Open risk, latency.** Real-08 time to first audio p50 / p95 is 1,891 / 2,910 ms, above the section 3 targets (800 / 1,500 ms). Time to answer p95 is 10,226 ms (max 22,322 ms), above real-06's 7,326 ms. Barge-in p50 is 1,380 ms, slower than real-06's 1,082 ms. One turn still waited 10,274 ms from end of turn to its model request. See [BENCHMARKS.md](BENCHMARKS.md).
- **Open risk, dashboard access:** the dashboard is no longer public; it needs a login. Users are created only with `pnpm user:create` (no sign-up, invitations or password reset). If an operator forgets the app role password or the owner URL leaks, RLS no longer protects the data: the owner role bypasses it.
- **`/talk` without `TALK_TOKEN_SECRET`:** a development gateway runs every browser session as the demo tenant (with a startup warning); production refuses them.
- **Capacity is a safety cap:** `MAX_CONCURRENT_CALLS` defaults to 20. The committed load-m6 result (150 concurrent calls on Apple M2, fake providers) measures the gateway alone, not provider rate limits, so the cap was left unchanged.
- **No real transfer has been made:** the Twilio telephony control is unit-tested only. Voicemail notifications (email or SMS) do not exist; owners see voicemails in the dashboard.
- **Definer functions:** the role that runs migrations must be a superuser or have BYPASSRLS, or the login and phone lookups find nothing (ADR 0010).
- **Retention schedule** is off by default (`RETENTION_SCHEDULE=false`); a deployment turns it on in one gateway or more (the lock makes that safe). The audit log has no retention limit.
- Calls from before M2 have no outcome and show "Not recorded" on `/calls`.
- The gateway runs from source with tsx. pnpm is pinned to 10; TypeScript to 5.9.

## 6. Milestones

Each milestone is one PR. The next starts when the previous merges.

- **M0 Foundation:** AGENTS.md, monorepo scaffold, Postgres in Docker on non-default ports, gateway health and WebSocket ping, web status page, simulator package, CI. Done when CI is green and the Mac verify commands pass.
- **M1 Voice loop:** browser mic to gateway to streaming ASR to LLM to streaming TTS, with barge-in and an on-screen per-turn latency overlay; fake providers for tests; real providers behind env keys. Done when Vijay can talk to it in the browser and interrupt it.
- **M2 Tools and dashboard:** calendar booking and SMS confirmation tools (fake by default), calls and turns persisted, Next.js transcript dashboard. Done when a booked appointment from a voice call appears in the dashboard.
- **M3 Local phone media:** Twilio Media Streams, recording disclosure, gateway-side WAV recordings and dashboard playback. Done when `pnpm phone:sim` runs end to end on Deepgram, Haiku and Cartesia on Vijay’s Mac, with the resulting phone turn and recording in the dashboard. A real phone call and Fly.io deployment are out of scope. Real calls need a paid Twilio account.
- **M4 Simulator and benchmarks:** 20 scripted caller scenarios with pauses, noise, and interruptions. CI scores all cases with fakes. `BENCHMARKS.md` and its SVGs are generated from committed real reports and show placeholders until a report is available.
- **M4.5 Latency round:** Vijay approved this before M5. ADR 0006 describes the changes and the real-04 comparison against the committed real-03 baseline. Latency round 2 (ADR 0008), also approved before M5, targets tool turns. The variance round (ADR 0009) prepared real-06, the last real run before M5, which passed 20/20 (committed in `results/`).
- **M5 Multi-tenant and compliance:** auth, Postgres row-level security, isolation tests, PII redaction, audit log, retention and deletion, consent disclosure, Stripe in test mode (ADR 0010).
- **M6 Pilot hardening:** warm transfer, voicemail, reconnect and failure handling, graceful drain, a capacity limit and load test with synthetic callers, OpenTelemetry dashboards and a local status page (ADR 0011). This is the last roadmap milestone; deployment and a real pilot are not part of it.

## 7. Results (placeholders until measured)

Every cell stays a bracketed placeholder until a committed results JSON in `results/` backs it.

| Metric                 | Value              | Source         |
| ---------------------- | ------------------ | -------------- |
| Turn latency p50 / p95 | [ms] / [ms]        | [results file] |
| Barge-in latency       | [ms]               | [results file] |
| Task success           | [% of scenarios]   | [results file] |
| Capacity               | [concurrent calls] | [results file] |
| Real usage             | [calls handled]    | [results file] |
| Cost per call-minute   | [$]                | [results file] |

## 8. Local ports

Parley must run alongside other Docker stacks on the same Mac.

Never bind these default host ports: 5432, 3000, 6379, 9090, 3200, 4317, 4318. The compose project name is `parley`.

| Service                   | Host port    |
| ------------------------- | ------------ |
| Postgres                  | 5433         |
| Gateway                   | 8788         |
| Web                       | 3100         |
| Redis (reserved)          | 6380         |
| OTel collector (M6, `pnpm obs:up`) | 14317, 14318 |
| Grafana (M6, `pnpm obs:up`) | 3300 |
| Prometheus (M6, `pnpm obs:up`) | 9091 |
| Tempo (M6, `pnpm obs:up`) | 3201 |
| Bench gateway (`pnpm bench`) | 18788 |
| Load gateway (`pnpm load`) | 18789 |

## 9. Standing rules (non-negotiable)

- **Never merge, tag or release.** Only Vijay merges, on his explicit word. Open a PR and stop.
- **No secrets anywhere:** no keys or tokens in the repo, commits, logs, prompts, traces or PR text. Read them from env vars. `.env` is gitignored; `.env.example` is the committed template with empty values.
- **Never invent numbers.** Benchmarks, README and resume text use only measured results with raw JSON in `results/`. Otherwise leave bracketed placeholders.
- **zsh-safe commands:** never use angle brackets in commands; use ALL_CAPS placeholders like `PR_NUMBER`. One command per line.
- **Mac first:** Apple Silicon, Docker Desktop, zsh, no Homebrew. Do not require brew. Every PR body lists the exact Mac commands to verify it.
- **Low cost:** fake providers by default (`PARLEY_PROVIDERS=fake`). Real provider calls only when a brief says so, behind an explicit opt-in, never in CI. Any real-money step needs a written estimate and Vijay's OK first.
- **One PR per milestone;** keep CI green; update Current state (section 5) and README in every PR.
- **Clean room:** no code or ideas from the owner's other repositories.

## 10. Working in this repo

From the repo root:

```
pnpm install
pnpm db:up
pnpm db:migrate
pnpm db:seed
pnpm check
pnpm dev
```

- `pnpm check` runs Biome, the TypeScript typecheck and every Vitest suite. DB tests need Postgres from `pnpm db:up` and `DATABASE_URL` set; scripts load `.env` from the repo root. Tests reach the app role with `POSTGRES_APP_PASSWORD` (default `parley_app_dev`).
- Tenant data (M5): a new tenant-owned table gets a `tenant_id`, an entry in `TENANT_TABLES` (`packages/db/src/tenant.ts`) and a forced RLS policy plus grants in a migration; the isolation test fails otherwise. Runtime queries go through `withTenant` or `withTenantSql`; never connect the gateway or web with the owner URL.
- Python: `cd sim`, then `uv run ruff check .` and `uv run pytest`.
- Load and observability (M6): `pnpm load --run-id RUN_ID` writes `results/m6-load-RUN_ID.json` (commit only a run the owner made, then `pnpm bench:md`); `pnpm obs:up`, then `OTEL_ENABLED=true` on the gateway, and Grafana at `http://localhost:3300`; `pnpm obs:down`.
- Schema change: edit `packages/db/src/schema.ts`, then `pnpm --filter @parley/db db:generate` and commit the generated SQL in `packages/db/drizzle/`. Never hand-edit applied migrations.
- WebSocket messages: add the variant to the union in `packages/shared/src/messages.ts` first; the gateway rejects anything the schema does not accept. Binary frames use the format in `packages/shared/src/audio.ts`.
- Providers: add a new one behind the interfaces in `apps/gateway/src/providers/types.ts`, with a deterministic fake for tests, and select it in `router.ts`. Tests and CI never call paid APIs.
- Voice loop: open `http://localhost:3100/talk` with `pnpm dev` running. `pnpm measure:m1 --channel browser` exports browser timings. `pnpm phone:sim` and `pnpm measure:m3` exercise and export phone timings.
- Tools: add one in `apps/gateway/src/tools/toolbox.ts` with a Zod input schema in `packages/shared/src/tools.ts`. Keep it tenant-scoped, return failures as results (never throw), and make anything that writes idempotent.
- Dashboard data: add tenant-scoped queries to `packages/db/src/dashboard.ts` with tests; the web app imports `@parley/db/dashboard`, `@parley/db/client` and `@parley/db/constants`, never the package root (it pulls in migration code).
- Hand-written SQL in a migration (for example the exclusion constraint) is allowed only before the migration is applied anywhere; say so in the schema file.

# ADR 0003: Tools, bookings and the dashboard

Status: accepted (M2)

## Context

M2 makes the agent useful. It can:

- check availability;
- book an appointment;
- text a confirmation.

A dashboard shows calls, transcripts, outcomes and bookings. The design needs to hold up when:

- a request is retried;
- a caller interrupts mid-tool;
- two callers want the same slot.

Tests still cost nothing.

## Tenant configuration

`tenants.timezone` (IANA) and `tenants.business_config` (jsonb) hold everything a booking depends on, validated by `businessConfigSchema` in `packages/shared`:

- weekly open intervals (an empty day is closed);
- slot length (start times step by it from each opening time);
- services with their durations.

All times the caller says, all hours and all slot math are local to the tenant. Instants are stored in UTC (`timestamptz`). The time-zone helpers (`packages/shared/src/time.ts`) use `Intl`, so there is no date library to add. `zonedToUtc` takes the offset at the result rather than at the guess, which handles DST changes. A time inside a spring-forward gap resolves to the next real instant. Tests cover both the March and November changes for America/Indiana/Indianapolis.

## Tools

`apps/gateway/src/tools/toolbox.ts` defines three tools, each with a Zod input schema from `packages/shared/src/tools.ts`. The same schema validates the input and becomes the JSON Schema the LLM sees (`z.toJSONSchema`). Every tool runs with the session's tenant id; nothing in the input can name a tenant.

- **`check_availability(service, date)`** computes free start times from hours, slot length, the service's duration and existing confirmed bookings, skipping times already past. It returns at most 12, plus a count of the rest.
- **`book_appointment(service, start, customer_name, customer_phone)`** checks the service, normalizes the phone to E.164, checks the slot fits inside opening hours and is in the future, then inserts. Failures come back as `ok: false` with a reason: `slot_taken`, `outside_hours`, `invalid_phone`, `unknown_service` or `in_the_past`.
- **`send_sms_confirmation(booking_id)`** sends through the `SmsProvider` and records the attempt in `sms_messages`, sent or failed. A second call for a booking that already has a sent text does nothing.

Tool errors never throw into the call:

- **Business failures** are ordinary results the model can explain.
- **Bad input and unexpected errors** are `is_error` tool results.

## Idempotency and double booking

The database is the final word, not the tool code:

- **Idempotency.** Each booking carries `idempotency_key = call_id:service:start (UTC ISO)`, with a unique index on `(tenant_id, idempotency_key)`. A retried request, or the model calling `book_appointment` again after an interruption, returns the original booking (`already_booked: true`) instead of creating a second one.
- **No overlaps.** An exclusion constraint, `EXCLUDE USING gist (tenant_id WITH =, tstzrange(start_at, end_at) WITH &&) WHERE status = 'confirmed'` (needs `btree_gist`), rejects any overlapping confirmed booking for the same tenant, whichever call or process inserts it. The tool maps that error (`23P01`) to `slot_taken`. drizzle-kit cannot express EXCLUDE constraints, so it is added in raw SQL at the end of migration `0004`. The schema file says so.
- **Other constraints:** a CHECK keeps phones in E.164, and another keeps `end_at > start_at`. `bookings (call_id, tenant_id)` references `calls (id, tenant_id)` and `sms_messages (booking_id, tenant_id)` references `bookings (id, tenant_id)`, so neither can point across tenants.

## The tool-use loop

LLM providers now stream one round of events: text deltas, a tool-use start (for first-token timing), complete tool calls, and an end event carrying the full assistant message. `CallSession` runs the loop:

1. Stream a round. Text from any round goes to TTS sentence by sentence as it arrives, so "Let me check that" is spoken before the tool runs.
2. If the round stopped for tool use, run its tool calls in order and add their results to the history.
3. Repeat, at most 4 tool rounds per turn. The next request then sets `tool_choice: none`, so the model must answer in words.

History rules that keep every request valid:

- **Raw content.** Each finished round's assistant message goes into the history with the provider's raw content (Anthropic thinking blocks included) and is sent back unchanged, as the API requires for tool use with thinking.
- **Interrupted tools.** If the caller barges in during a tool round, the LLM request is aborted and nothing more is spoken for that turn. A tool already running finishes: bookings are idempotent, so letting it finish is safe. Its result is still added to the history, and the next turn waits for it, so the history never has a tool call without its result.
- **Superseded turns.** A turn superseded while thinking (see ADR 0002) behaves the same way.

## Filler line

A booking round trip (LLM decides on a tool, tool runs, LLM answers) can leave the caller in silence. If a tool round has been running for `TOOL_FILLER_MS` (default 700 ms) and the agent has not said anything in this turn, the gateway speaks "One moment, let me check that." through TTS, at most once per turn. It is skipped when the model already said something, such as "Let me check Saturday for you."

Under [ADR 0006](0006-latency-round.md), when the model requests availability after already spending that silence budget, the filler can start immediately. This leaves the lookup and follow-up model round free to run while the caller hears the acknowledgment.

The filler is real agent audio. A filler turn's `t_tts_first_byte` and `t_playback_start` are therefore the filler's, and its turn latency measures time to the filler. `turns.filler_spoken` and the `measure:m1` output flag those turns.

## Prompt and caching

The system prompt is built from the tenant's name, services and hours. It also describes the booking procedure:

- check before offering a time;
- ask for the name and mobile number if missing;
- book, then text the confirmation;
- read back the service, day, time and name.

That prompt only changes when the business config does, and Anthropic requests mark it, and the last tool definition, with `cache_control` (`buildAnthropicParams`). The current local date, weekday and time go in a separate system block after the cache breakpoint, so relative dates resolve without invalidating the cache every minute. The tool-result round reuses the same tool definitions and system prefix. Anthropic only caches prefixes above a model-specific minimum length; a shorter prompt is simply not cached.

The server-side refusal fallback is still not enabled, as in M1: the model is chosen at runtime.

## SMS: fake by default

`SmsProvider` has two implementations:

- **`FakeSms`** (`PARLEY_SMS=fake`, the default, and the only one tests and CI use) sends nothing.
- **`TwilioSms`** posts to Twilio's REST API with `fetch`, so there is no new dependency. It is used only with `PARLEY_SMS=twilio`. Config then requires `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN` and `TWILIO_PHONE_NUMBER`, and fails fast naming any missing one without printing values. Its tests inject `fetch`, so no network is used.

Either way, the tool records the message in `sms_messages`, and the dashboard labels fake texts "not actually sent". No real SMS has been sent; real texts cost money and stay opt-in.

## Call outcome

When a call ends, `calls.outcome` is set in one SQL statement from the database's own rows. The first rule that matches wins:

1. `booked` if the call has a confirmed booking;
2. else `error` if the call ended failed;
3. else `abandoned` if the caller never completed a turn;
4. else `no_booking`.

## Dashboard

`apps/web` has `/calls`, `/calls/CALL_ID` and `/bookings` as dynamic server components. They read Postgres through `@parley/db/dashboard`. Every query there takes a tenant id and filters by it; tests show another tenant's calls and bookings stay invisible. There is no auth until M5, so the web app always passes the demo tenant's id (`DASHBOARD_TENANT_ID` in `apps/web/lib/db.ts`). Times display in the tenant's time zone.

## Fake mode demo

In fake mode the router wires the fake ASR to three scripted caller lines and the fake LLM to `bookingDemoScript`. Speaking on `/talk` books a real row through the real tools and stores:

- a fake text;
- the call's transcript;
- an outcome of `booked`.

All of it shows on `/calls` and `/bookings`, offline and at no cost.

## Consequences

- **Cancel or reschedule** need a new tool and a status change; the exclusion constraint already ignores cancelled bookings.
- **Moving the outcome rule** into application code would lose the "database's own rows" property; keep it in SQL.
- **Multi-tenant dashboards** (M5) need auth to choose the tenant; the query layer is already tenant-scoped.

The booking exclusion constraint allows one confirmed booking per overlapping time slot per tenant. This models a one-chair shop. Multi-staff availability and per-staff capacity are future work.

### Checking a specific start time

When the caller provides an exact time, the agent passes `requested_start` to `check_availability`. The tool returns an explicit availability flag from the full list of free slots and, for an unavailable start, the closest alternatives on that date. It still returns the bounded daily list for callers who want to browse openings. An available time beyond that list is still eligible for a positive exact-time answer.

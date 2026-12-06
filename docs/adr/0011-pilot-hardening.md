# ADR 0011: M6 pilot hardening

Accepted for M6, the last roadmap milestone. Zero spend: fake providers and the simulated phone line only. There was no real call, no Twilio number, no deploy and no paid provider run. ADR 0004 still holds: a real phone call needs a paid Twilio account and the owner's written OK.

## Why

A pilot business needs the receptionist to behave well when things go wrong:

- **A caller wants a person.** The call should go to someone, or the caller should be able to leave a message.
- **A provider drops.** The call should continue, or the caller should hear what happened, instead of silence.
- **A deploy restarts the gateway.** Calls in progress should finish rather than be cut off.
- **Too many people call at once.** Callers past the limit should be able to leave a message.

M6 adds:

- warm transfer;
- voicemail;
- reconnect and failure handling;
- graceful drain;
- a capacity limit and a load test that measures it;
- local OpenTelemetry dashboards and a local status page.

It also closes the M5 leftovers (section "M5 leftovers").

## Warm transfer

- **The tool:** `transfer_to_human` (input: one short line for the staff member) is offered on phone calls only. The prompt tells the model to call it when the caller asks for a person.
- **The hand-off:**
  1. The model's tool call goes to the session; no data tool runs.
  2. The agent says one line, "One moment, I'm connecting you with someone from the team."
  3. After that line plays (its Twilio mark comes back), the gateway asks `TelephonyControl` to transfer the live call to `tenants.transfer_phone`.
  4. The gateway ends its side.
- **`TelephonyControl`:** an interface with a fake (the default, `PARLEY_TELEPHONY=fake`), which only records the transfer, and a Twilio implementation.
- **The Twilio implementation:**
  - It updates the live call over the REST API with `<Dial><Number url="…/twilio/whisper?summary=…&sig=…">` the staff number.
  - Twilio fetches the whisper URL and reads the one-line summary to the staff member before connecting the caller.
  - The whisper route checks Twilio's signature and Parley's own HMAC over the summary, so it only ever speaks what the gateway asked for.
  - It is unit-tested with an injected `fetch` only and was never called for real.
- **Recording the transfer:** the call row gets outcome `transferred` and `transfer_to_last4`, never the full number. An audit row `call_transfer` is written with meta `{ reason: "caller_request" }`. Spans and metrics count transfers without numbers.
- **No transfer number, or the transfer fails:** the agent says nobody is available and takes a voicemail (reason `no_transfer_number`).

## Voicemail

**When a call becomes a voicemail:**

- the caller asks (`leave_voicemail` tool, phone calls only);
- `transfer_to_human` has no number;
- the gateway is over `MAX_CONCURRENT_CALLS`;
- the gateway is draining;
- a provider failure could not be recovered.

**Consent (M5) first.** The tenant's disclosure always plays first, and no caller audio reaches ASR or the recording before it starts. For over-capacity and draining calls, the disclosure is followed directly by "We can't take your call right now. Please leave a message after this, and we'll call you back."

**During the voicemail:**

- The caller channel keeps recording into the call's WAV.
- The configured ASR transcribes, and the session only collects finals. There are no agent turns, and finals flushed when the stream closes at hang-up still count.
- The voicemail ends when the caller hangs up, or after `VOICEMAIL_MAX_SECONDS` (default 120), when the gateway hangs up.

**Storage:**

- The recording row, as for any phone call.
- One caller turn with the transcript. Card numbers and SSNs are masked as in M5; a phone number to call back is kept.
- The call row gets outcome `voicemail` and `voicemail_reason`.

**The dashboard:**

- `/calls` has an "All calls / Voicemails" filter.
- The call page says why the call became a voicemail.
- Retention and owner delete treat a voicemail like any call, recording file included.

## Failure policy

Every failure is logged at warn with the call id and stage. The call row records the last `failure_stage` (asr, tts, llm) and a `failure_count`, and the `parley.failures` metric counts it by stage.

| Failure | What happens |
| --- | --- |
| ASR socket drops | Reconnect once, after a backoff of 250 ms × 2^n. The caller audio since the last final (at most 10 s) is kept and replayed into the new stream, so words in flight are not lost. Audio offsets are shifted, so barge-in and turn timing stay on the call's timeline. |
| ASR reconnect fails (a new drop within 5 s of a reconnect, or a 4th drop) | Fallback line. On a phone call: "Sorry, I'm having trouble right now. Please leave a message after this, and we'll call you back." Then voicemail. The recording continues; the transcript is whatever the ASR still gave. On the browser demo: "Sorry, I'm having trouble right now. Please try again in a moment." Then the session ends, since it cannot listen. |
| TTS drops before any of the reply played | Retry once on a new stream, after the backoff, with the same text. Nothing was heard, so nothing repeats. |
| TTS drops after part of the reply played | Stop there and keep listening. The half-spoken reply is not repeated. What was heard stays in the model's history. |
| TTS retry fails | Fallback line (phone: then voicemail). |
| A fixed line (disclosure, goodbye, fallback) cannot be spoken | Hang up; the call is recorded as failed. Without TTS there is no voice to fall back to. |
| LLM error, or no event for `LLM_TIMEOUT_MS` (default 10 s) | Fallback line. Phone: then voicemail. Browser: then keep listening. |

## Graceful drain

The first SIGTERM or SIGINT starts the drain:

1. **Stop taking calls.**
   - `/readyz` answers 503 `{"status":"draining","draining":true,"active_calls":N}`.
   - New phone calls go to voicemail (reason `draining`).
   - New browser sessions are refused with error `unavailable` ("The gateway is shutting down…") and close code 1013.
2. **Wait** up to `DRAIN_TIMEOUT_MS` (default 30 s) for active calls to end.
3. **Say goodbye** ("Thanks for calling. Goodbye.") on any call still open, then wait up to 15 s for those calls to close. Each call writes its recording and call row as it ends. Anything still open after that is ended without a goodbye.
4. **Exit:** close the server and database pool, flush telemetry, and exit 0.

A second signal exits at once with status 1.

`test/drain.test.ts` covers all of this with a real gateway process, fake providers and the simulated phone line:

- readyz 503;
- the browser refusal;
- a voicemail while draining;
- an active call finishing on its own;
- the timeout goodbye;
- the second signal.

## Capacity limit

- **The setting:** `MAX_CONCURRENT_CALLS` defaults to **20**. That is a deliberately conservative safety cap, not a measurement. No load report is committed yet, and the default should be revised from the first committed one, run on the hardware a pilot uses.
- **Over the limit:**
  - Phone calls go to voicemail (reason `over_capacity`). They are counted in the gateway's lifecycle counters, in `parley.voicemails{reason=over_capacity}` and on the call row.
  - Browser sessions are refused with `unavailable`.
- **What counts:** voicemail-only calls count toward the limit too, because they still hold a recorder and an ASR stream.

## Load test

**What it does.** `pnpm load --run-id RUN_ID [--steps 1,5,10,20,40,60,80,100] [--turns 3]`:

1. Refuses a run id that already has `results/m6-load-RUN_ID.json`, before starting anything.
2. Starts a bench gateway like `pnpm bench`: `PARLEY_BENCH=true`, fake providers, the pinned calendar date, and `MAX_CONCURRENT_CALLS` above the largest step, so the cap does not decide the result.
3. For each step N, places N synthetic calls over the Twilio media protocol, their starts spread over one second. Each call:
   - streams real-time 20 ms mu-law frames;
   - acknowledges playback marks when the agent audio before them would have finished playing;
   - waits for the greeting;
   - takes `--turns` turns of the fake booking script (availability, booking and text tools run against Postgres), each answered;
   - hangs up.
4. Records per step:
   - concurrent calls, completed and failed (with reasons);
   - turn latency p50 and p95, nearest rank, from the stored `t_playback_start - t_speech_end` of those calls;
   - event-loop lag p99 and max, sampled each second from the gateway's `/internal/runtime` (bench gateways only);
   - CPU (mean and max, as a percentage of one core) and maximum RSS.
5. Stops at the first failing step. Writes the JSON with the machine (CPU model, core count, memory, OS, Node version) and the commit, plus whether the tree had uncommitted changes.

**Thresholds,** fixed here before any capacity run and not tuned after one. A step passes when all of these hold:

| Check | Threshold | Why |
| --- | --- | --- |
| Failed calls | 0 | A level where any call drops or goes unanswered is not a level a pilot can run at. |
| Turn latency p95 | at most the 1-call step's p95 + 250 ms | Fake providers have fixed delays, so the 1-call step is the baseline and growth over it is the gateway's own queueing. 250 ms is a caller-noticeable addition: almost a third of the 800 ms p50 target (section 3), before real providers add theirs. |
| Event-loop lag p99 | at most 50 ms | Phone audio leaves in 20 ms frames; a p99 lag over 50 ms means frames regularly bunch up by more than two frames, and barge-in and mark timing drift. |

**Capacity** is the highest step that passes, with every lower step passing. CPU and memory are recorded but not thresholds: they depend on the machine.

**When every step passes,** the plan ran out before the gateway did. The JSON then sets `capacity_is_lower_bound: true`, and `BENCHMARKS.md` says "at least N concurrent calls" on the named machine. That is a lower bound, not a measured ceiling; a plan with higher steps is needed to find the limit. When a step fails, `capacity_is_lower_bound` is false and N is the measured capacity.

**What it measures.** The gateway alone, on one machine, with fake ASR, LLM and TTS. It says nothing about provider rate limits, provider latency, network or real telephony. A real pilot's limit will be the lower of this and the providers' concurrency limits. The JSON's `measures` field says the same.

**Where the numbers go.**

- `BENCHMARKS.md` has a capacity section generated by `pnpm bench:md` from committed `results/m6-load-*.json`. It stays a placeholder until one is committed; no capacity number is typed by hand.
- CI runs a tiny plan (`--steps 1,2 --turns 2`) only to prove the command works, and uploads its JSON as an artifact. CI never commits numbers.

## Observability

**Telemetry is off by default.** With `OTEL_ENABLED=true` the gateway exports spans and metrics over OTLP/HTTP to `OTEL_EXPORTER_OTLP_ENDPOINT` (default `http://127.0.0.1:14318`).

**Spans:**

- one `call` span per call;
- one `turn` span per agent turn, from caller speech end to first agent audio;
- child spans `asr_final`, `llm_first_token`, `tts_first_byte`, `transport` (the section 3 stages, from the stored timestamps) and `tool_calls`.

**Metrics:**

- `parley.calls.active`;
- `parley.calls` by status;
- `parley.turns` by end reason;
- `parley.failures` by stage;
- `parley.drains`;
- `parley.voicemails` by reason;
- `parley.transfers`;
- the histogram `parley.turn.stage.duration` by stage.

**Attributes** are the tenant id, call id, channel, turn index, end reason, answer path, failure stage and voicemail reason. Never caller words, names or numbers; a test checks the exported spans.

**The local stack:** `pnpm obs:up` starts the compose profile `observability` in project `parley`:

| Service | Image (pinned by digest) | Host port (127.0.0.1) |
| --- | --- | --- |
| OpenTelemetry collector | otel/opentelemetry-collector-contrib 0.166.0 | 14317 (gRPC), 14318 (HTTP) |
| Tempo | grafana/tempo 2.10.10 | 3201 |
| Prometheus | prom/prometheus v3.16.0 | 9091 |
| Grafana | grafana/grafana 12.4.16 | 3300 |

- **Ports:** these are the reserved ports in AGENTS.md section 8; none of the forbidden defaults are bound on the host.
- **Routing:** the collector sends traces to Tempo and exposes metrics for Prometheus.
- **Grafana:** provisions both data sources and the "Parley gateway" dashboard. It shows active calls, failures by stage, voicemails, transfers and drains, turn latency by stage at p50 and p95, turns by end reason, and calls by status. Anonymous viewers can read it; it is bound to 127.0.0.1.
- **Stopping:** `pnpm obs:down` stops and removes the four containers and leaves Postgres running.

## Status page

- **Where:** `/status` in the web app is public. The proxy lets it through, it needs no login, and it is local only; there is no hosted status page.
- **What it shows:** the gateway's readiness and whether it is draining, the active call count (from `/readyz`), and the dates of the last commits that touched the bench and load reports. Counts and dates only, no tenant or caller data.

## M5 leftovers

- **Unknown dialled numbers** are rejected: the voice webhook answers `<Say>Sorry, this number is not in service. Goodbye.</Say><Hangup/>`, with no stream and no call row. The demo fallback stays in two cases:
  - a bench gateway (`PARLEY_BENCH=true`);
  - the simulator's token path. A media stream whose token names no tenant is accepted only from a local client and runs as the demo tenant, or as an isolated simulator tenant.
- **`/talk` runs as the signed-in user's tenant.**
  - The web app's `/api/talk-token` signs a 60-second token for the session's tenant with `TALK_TOKEN_SECRET`, shared with the gateway. The browser sends it in `session.start`.
  - The gateway refuses a missing or bad token when the secret is set. Without the secret, a development gateway keeps the demo tenant with a warning, and a production gateway refuses.
- **The login rate limit is atomic:** each attempt runs in one transaction behind a per-email advisory lock, so 12 parallel wrong guesses count exactly 5 failures.
- **Stripe events out of order:** `stripe_events.event_created_at` and `tenants.subscription_event_at` are stored. An event created before the last applied one is recorded, so a redelivery is a duplicate, but changes nothing (result `stale`).
- **`pnpm bench`** checks for the run id's result files before starting anything, so a taken id no longer reaches the report step.
- **The goodbye test** uses a 2 s call.
- **Retention on a schedule:** with `RETENTION_SCHEDULE=true` the gateway runs the purge once a day as the app role.
  - Tenants are listed through the SECURITY DEFINER function `parley_tenant_ids()` (migration 0009, ids only), and each purge runs under that tenant's RLS.
  - A session-level Postgres advisory lock makes sure two processes never run it together. `pnpm retention:run` uses the same lock.

## Not done

- **Real calls:** no real phone call, transfer or Twilio number. The Twilio telephony control is unit-tested only.
- **Capacity:** `MAX_CONCURRENT_CALLS` stays a safety cap until a committed load report backs a number.
- **Latency:** this round changes nothing. It stays an open risk (real-06 turn p50 2256 ms, n = 42).
- **Status page:** there is no hosted status page, alerting or paging.
- **Voicemail notifications:** nobody is notified of a new voicemail by email or SMS; owners see it in the dashboard.

## Outcome: load-m6

Vijay's run, committed as [results/m6-load-load-m6.json](../../results/m6-load-load-m6.json): `pnpm load --run-id load-m6 --steps 1,25,50,100,150,200,300` at `a48b5cd` (clean tree), on Apple M2, 8 cores, 8 GB, darwin 27.3.0, Node v24.19.0. It measures the gateway with fake providers, not provider rate limits, provider latency, network or real telephony.

**Capacity: 150 concurrent calls** (`capacity_is_lower_bound: false`): the 150-call step passed, and the next step failed.

- **Baseline:** the 1-call step had turn latency p50 450 ms and p95 459 ms (n = 3), so the p95 limit for every step was 459 + 250 = 709 ms.
- **At 150 calls:** all 150 calls completed, turn latency p50 428 ms and p95 508 ms (n = 450), event-loop lag p99 14.42 ms, CPU mean 58.4% of one core, RSS max 415.2 MB.
- **The failing step, 200 calls:** all 200 calls completed and event-loop lag p99 was 31.56 ms, within 50 ms. But turn latency p95 was 936 ms (p50 431 ms, n = 600), over the 709 ms limit, so it failed `turn_latency_p95`. CPU mean was 64.3% and max 110.7% of one core, which is consistent with the gateway's main thread running short of CPU at that load. The JSON does not record the cause directly.
- **Not run:** the 300-call step, because the load test stops at the first failing step.

`MAX_CONCURRENT_CALLS` stays 20, as decided above; this result is on one development machine with fake providers, and a pilot's limit will also depend on the providers' own concurrency limits.

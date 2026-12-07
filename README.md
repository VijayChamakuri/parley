# Parley

Parley is a real-time AI voice receptionist for small service businesses: it answers a caller, checks availability and books appointments over voice, and stops talking when the caller interrupts. It was built and benchmarked end to end at zero cost, with fake providers by default, a scripted caller simulator, and every published number backed by a committed results file.

## Results

| Metric | Value | Source |
| --- | --- | --- |
| Task success, real-08 | 20/20 scripted scenarios | [results/m4-bench-real-08.json](results/m4-bench-real-08.json) |
| Time to first audio p50 / p95, real-08 | 1891 ms / 2910 ms (n = 42) | [results/m4-bench-real-08.json](results/m4-bench-real-08.json) |
| Time to answer p50 / p95, real-08 | 2454 ms / 10226 ms (n = 42) | [results/m4-bench-real-08.json](results/m4-bench-real-08.json) |
| Barge-in latency p50, real-08 | 1380 ms (n = 4) | [results/m4-bench-real-08.json](results/m4-bench-real-08.json) |
| Capacity, load-m6 | 150 concurrent simulated calls on Apple M2, fake providers | [results/m6-load-load-m6.json](results/m6-load-load-m6.json) |
| Turn latency p95 at 150 calls, load-m6 | 508 ms | [results/m6-load-load-m6.json](results/m6-load-load-m6.json) |
| Failed calls at 150 calls, load-m6 | 0 of 150 | [results/m6-load-load-m6.json](results/m6-load-load-m6.json) |

The latency goals (p50 800 ms, p95 1500 ms) are not met; see [ADR 0012](docs/adr/0012-latency-round-3.md#outcome-after-fixes-real-08).

Real-08 used Deepgram ASR, Anthropic Claude Haiku 5.5 and Deepgram Aura TTS against simulated callers over the local phone transport. Time to first audio is caller speech end to the first agent audio frame sent (a reply or a filler line); time to answer ends at the actual answer's audio. All runs are in [BENCHMARKS.md](BENCHMARKS.md).

## How it works

```mermaid
flowchart LR
  caller["Caller audio: browser /talk or local Twilio Media Streams sim"] --> gw["Gateway, Fastify"]
  gw --> asr["Deepgram nova-3 streaming ASR"]
  asr --> eot["End-of-turn gate"]
  eot --> llm["Anthropic Claude Haiku with tools: check_availability, book_appointment, transfer_to_human, leave_voicemail"]
  llm --> answer{"Templated answer or model text"}
  answer --> tts["Deepgram Aura TTS"]
  tts --> out["Caller"]
  gw --- pg[("Postgres with row-level security")]
  pg --- dash["Dashboard, Next.js"]
  gw -.-> otel["OpenTelemetry"]
```

For the full system and how it differs from the original blueprint, see [docs/architecture.md](docs/architecture.md).

What is hard about it:

- **Turn taking.** The gateway must decide when the caller has finished without cutting off a pause, and stop playback when the caller talks over it without stopping on noise or stale events. Barge-in needs confirmed words, and an end-of-turn gate holds incomplete phrases such as a half-spoken phone number. See [ADR 0002](docs/adr/0002-voice-loop.md) and [ADR 0012](docs/adr/0012-latency-round-3.md).
- **Overlapping the model with the caller.** A model request can start speculatively at a complete-sounding final and stay buffered until the turn is confirmed, and a tool starts as soon as its block is complete. See [ADR 0012](docs/adr/0012-latency-round-3.md).
- **Templated availability answers.** An unambiguous availability result is spoken as a deterministic sentence, skipping a second model round. See [ADR 0008](docs/adr/0008-latency-round-2.md).
- **Measuring it honestly.** Every turn stores its timestamps, and a Python simulator replays 20 scripted callers with pauses, noise and interruptions over the phone protocol; reports and charts are generated only from committed JSON. See [ADR 0005](docs/adr/0005-simulator-and-benchmarks.md).
- **Multi-tenant data.** Postgres row-level security is forced on every tenant table and the app role cannot bypass it, with PII masking, an audit log, retention and a recording disclosure. See [ADR 0010](docs/adr/0010-tenancy-and-compliance.md).
- **Pilot hardening.** Provider drops reconnect or fall back to a spoken line and voicemail, a restart drains active calls, and a capacity cap sends overflow to voicemail. See [ADR 0011](docs/adr/0011-pilot-hardening.md).

## Honest limitations

- **No real phone call was made.** Vijay's Twilio trial account blocks Stream and has no owned number, and he declined a paid upgrade, so calls are simulated over the local Media Streams protocol. A real call needs a paid Twilio account. The Twilio transfer is unit-tested only. ([ADR 0004](docs/adr/0004-phone-line-local.md), [ADR 0011](docs/adr/0011-pilot-hardening.md))
- **No hosted deployment.** There was no deploy, and there is no hosted status page, alerting or paging. ([ADR 0011](docs/adr/0011-pilot-hardening.md))
- **Latency goals are not met.** Real-08 time to first audio p50 is 1891 ms against the 800 ms goal, and p95 is 2910 ms against the 1500 ms goal. ([ADR 0012](docs/adr/0012-latency-round-3.md#outcome-after-fixes-real-08))
- **Barge-in is slow.** Real-08 barge-in p50 is 1380 ms (n = 4), slower than real-06's 1082 ms and far above the 200 ms goal. ([ADR 0012](docs/adr/0012-latency-round-3.md#outcome-after-fixes-real-08))
- **Answer latency tail.** Real-08 time to answer p95 is 10226 ms and the maximum is 22322 ms. ([ADR 0012](docs/adr/0012-latency-round-3.md#outcome-after-fixes-real-08))
- **Fake SMS and Stripe test mode only.** Texts are recorded, not sent, and billing refuses any key that is not a Stripe test key. ([ADR 0003](docs/adr/0003-tools-and-bookings.md), [ADR 0010](docs/adr/0010-tenancy-and-compliance.md))
- **Capacity was measured with fake providers only.** It says nothing about provider rate limits, provider latency, network or real telephony, so `MAX_CONCURRENT_CALLS` stays 20. ([ADR 0011](docs/adr/0011-pilot-hardening.md))

## Milestones

- **M1 and M2, voice loop, tools and dashboard.** The browser demo at `/talk` streams the mic to the gateway, books through tools against local Postgres and shows calls, transcripts and bookings in the dashboard. ([ADR 0002](docs/adr/0002-voice-loop.md), [ADR 0003](docs/adr/0003-tools-and-bookings.md))
- **M3, local phone media and recordings.** `pnpm phone:sim` streams a synthetic caller through the Twilio Media Streams WebSocket, and the gateway plays a recording notice, answers through the same pipeline and saves a stereo recording. ([ADR 0004](docs/adr/0004-phone-line-local.md))
- **M4, scripted voice evaluations.** The Python simulator replays 20 scenarios over the local phone transport, CI scores them with fakes, and [BENCHMARKS.md](BENCHMARKS.md) is generated from committed real-mode reports. ([ADR 0005](docs/adr/0005-simulator-and-benchmarks.md))
- **Latency rounds.** Three rounds added stage timings, templated answers, speculative requests and early tool execution; real-08 is the latest and recommended run, and latency round 3 is closed. ([ADR 0006](docs/adr/0006-latency-round.md), [ADR 0008](docs/adr/0008-latency-round-2.md), [ADR 0009](docs/adr/0009-real-run-variance.md), [ADR 0012](docs/adr/0012-latency-round-3.md))
- **M5, multi-tenant and compliance.** Logins, Postgres row-level security with table-by-table isolation tests, PII masking, an audit log, retention, a per-business disclosure and Stripe test-mode billing. ([ADR 0010](docs/adr/0010-tenancy-and-compliance.md))
- **M6, pilot hardening.** Warm transfer, voicemail, reconnect and fallback, graceful drain, a capacity cap with a load test, OpenTelemetry dashboards and a local `/status` page, all run locally at no cost. ([ADR 0011](docs/adr/0011-pilot-hardening.md))

Default voice and SMS providers are deterministic fakes for offline use and CI; real voice mode uses Deepgram, Anthropic and Deepgram Aura (Cartesia is optional, [ADR 0007](docs/adr/0007-deepgram-aura-tts.md)). See [AGENTS.md](AGENTS.md) for the current capabilities.

## Prerequisites

Apple Silicon Mac with zsh. No Homebrew needed.

- [Docker Desktop](https://www.docker.com/products/docker-desktop/)
- Node.js 22 or newer, with corepack (ships with Node)
- [uv](https://docs.astral.sh/uv/) for the Python simulator
- [gh](https://cli.github.com/), the GitHub CLI

## Quickstart

From the repo root:

```
cp -n .env.example .env
corepack enable
pnpm install
pnpm db:up
pnpm db:migrate
pnpm db:seed
pnpm check
pnpm dev
```

Then, in a second terminal tab:

```
curl -s http://localhost:8788/healthz
curl -s http://localhost:8788/readyz
open http://127.0.0.1:3100
```

Both curls should print JSON containing `"service":"parley-gateway"`. Stop `pnpm dev` with Ctrl+C, then stop Postgres with `pnpm db:down`.

**Upgrading an existing `.env` (M6):** copy the new `MAX_CONCURRENT_CALLS` through `OTEL_SERVICE_NAME` block from `.env.example` too. The defaults are safe. Set `TALK_TOKEN_SECRET` (`openssl rand -hex 32`) so `/talk` runs as your tenant instead of the demo tenant.

**Upgrading an existing `.env` (M5):** `cp -n` does not overwrite it, so copy these lines from `.env.example` into it, then run `pnpm db:migrate` again: `POSTGRES_APP_PASSWORD`, `DATABASE_URL_APP` and, for a demo login, `DEMO_OWNER_PASSWORD` (12 characters or more). The gateway refuses to start without `DATABASE_URL_APP`.

## Log in

The dashboard, including `/talk`, needs a login. Either set `DEMO_OWNER_PASSWORD` in `.env` and run `pnpm db:seed`, which creates the owner `owner@demo-barbershop.test`, or create a user yourself:

```
pnpm user:create --tenant 00000000-0000-4000-8000-000000000001 --email EMAIL --role owner
```

It asks for the password with a hidden prompt (or reads it from a pipe); it is never a command-line argument. Then open `http://127.0.0.1:3100/login`.

- **Owners** see everything, can show a caller's full number on a call page, delete a call, and open **Audit** and **Billing**.
- **Staff** see calls, bookings and the demo, with phone numbers masked.
- Five failed logins for one email lock it for 15 minutes. Sessions last 12 hours; **Log out** is in the top bar.

## Talk to it and book an appointment

Fake mode (the default, no keys, $0):

```
pnpm dev
open http://127.0.0.1:3100/talk
```

Press Start, allow the microphone, and say three things, pausing after each; the words themselves don't matter. The fake speech recognizer "hears" a caller who:

1. asks for a haircut on Saturday at 10,
2. gives the name Sam Lee and the number 317 555 0100,
3. says goodbye.

The fake agent runs the real tools: it checks availability, books the slot, records a confirmation text and reads the booking back. Speak while it is answering to interrupt it. Then see the result:

```
open http://127.0.0.1:3100/calls
open http://127.0.0.1:3100/bookings
```

Run the same call again and the agent says 10 AM is taken. The database refuses overlapping bookings.

Real mode (calls paid APIs):

1. In `.env`, set `PARLEY_PROVIDERS=real` and fill in `ANTHROPIC_API_KEY`, `ANTHROPIC_MODEL` and `DEEPGRAM_API_KEY`. The voice is Deepgram Aura by default (`TTS_PROVIDER=deepgram`, voice from `DEEPGRAM_TTS_MODEL`, default `aura-2-thalia-en`), using the same Deepgram key. For Cartesia instead, set `TTS_PROVIDER=cartesia` plus `CARTESIA_API_KEY` and `CARTESIA_VOICE_ID`. The gateway refuses to start in real mode if a required variable is missing, and names the missing ones.
2. Restart `pnpm dev` and open `http://127.0.0.1:3100/talk`. Use headphones so the agent does not hear itself.
3. Ask for an appointment in your own words: a service, a day and time, your name and a mobile number. Interrupt it a few times, then run:

```
pnpm measure:m1 --channel browser
```

That writes `results/m1-browser-turns-YYYYMMDD-HHMM.json` with the raw per-turn timings, p50 and p95 turn latency and barge-in latencies from your real-mode browser sessions.

Tuning: `END_OF_TURN_SILENCE_MS` (default 500) sets how long the gateway waits for more words after a final transcript segment before it answers. Lower values answer sooner and can cut off a slow speaker. `0` disables the ordinary gateway timer. Deepgram uses 300 ms acoustic endpointing, and incomplete scheduling phrases get a separate continuation window. Trailing phone fragments use `PHONE_CONTINUATION_MS` (default 2500). `BARGE_IN_MIN_WORDS` (default 2) is how many of your words it takes to interrupt the agent while it speaks. `BARGE_IN_ONSET_WINDOW_MS` (default 1500) limits how far before those words a detected speech onset still counts as the start of the interruption. `TOOL_FILLER_MS` (default 700) sets the tool filler delay. When the model uses that silence budget before requesting availability, the agent can say "One moment, let me check that" as soon as the request begins. A breath or click never interrupts it, and higher values mean fewer false interruptions but slower real ones. `TEMPLATED_AVAILABILITY` (default `true`) lets the agent answer an unambiguous availability result, or a confirmed booking with its text sent, with a fixed sentence instead of another model round. A template replaces preliminary model text if the availability lookup starts within `TEMPLATE_HOLD_MS`. Set it to `false` to have the model word every reply ([ADR 0008](docs/adr/0008-latency-round-2.md)). `LOG_ASR_SEGMENTS` (default `false`) logs every speech recognition result with its words and timings, to find where a caller's word went missing. It logs what callers say, so use it only locally or with the simulator's synthetic callers ([ADR 0009](docs/adr/0009-real-run-variance.md)). `ASR_INTERIM_RECOVERY` (default `true`) puts back up to 3 words that a Deepgram interim result had but the next final dropped, such as "ten" before "in the morning" after a pause. `PARLEY_BENCH` (default `false`) marks a local benchmark gateway. Only then is `PARLEY_CALENDAR_DATE` (YYYY-MM-DD) allowed: the agent's tools and model context use that date and the `PARLEY_CALENDAR_TIME` start, while latency timings use the real clock. Never set either in production.

Text messages stay fake (`PARLEY_SMS=fake`): they are stored and shown on the call page as "not actually sent". `PARLEY_SMS=twilio` sends real, paid texts and needs `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN` and `TWILIO_PHONE_NUMBER`. Don't turn it on without the owner's written OK.

### Latency round 3 settings

[ADR 0012](docs/adr/0012-latency-round-3.md) describes what the benchmark measures and compares real-06, real-07 and real-08. Latency round 3 is closed.

| Variable | Default | What it controls | M6 rollback |
| --- | --- | --- | --- |
| `ANTHROPIC_EFFORT` | `low` on supported models when unset | Effort for the existing model. An explicitly empty value omits effort. | Empty |
| `ANTHROPIC_MAX_TOKENS` | `1024` | Output token cap, including thinking | `4096` |
| `ANTHROPIC_THINKING` | `auto` | Use documented reduced thinking where supported. `adaptive` omits the setting. Explicit `disabled` or `between_tools` require a model that supports that mode. | `adaptive` |
| `EARLY_TOOL_START` | `true` | Run completed data-tool blocks while the model finishes its message | `false` |
| `SPECULATIVE_LLM` | `true` | Buffer an early request at a complete-sounding final. Discarded requests can still use credits. | `false` |
| `PHONE_CONTINUATION_MS` | `2500` | Wait for another ASR final after a trailing phone fragment | `1300` |
| `END_OF_TURN_COMPLETE_MS` | `250` | Short silence timer for complete, punctuated lines. Incomplete lines retain the continuation window. | `0` |
| `TTS_KEEP_WARM` | `true` | Reconnect the Aura socket between turns on close | `false` |
| `EARLY_CLAUSE` | `true` | Also release a meaningful first clause at a semicolon, colon or dash | `false` |
| `TEMPLATE_HOLD_MS` | `300` | Probe for an availability tool from the first model text delta. If none starts in time, stream the reply. | `0` |
| `FILLER_TIMING` | `true` | Cancel filler once the tool result arrives. Queue the post-filler gap if its audio is still queued or playing. | `false` |

## Test the phone pipeline locally

1. Complete the database setup in Quickstart.
2. Generate a stream secret with `openssl rand -hex 32` and save it as `TWILIO_STREAM_TOKEN_SECRET` in your gitignored `.env`. Keep `PARLEY_RECORDINGS=local` and `PARLEY_SMS=fake`. The gateway and simulator read the same file.
3. For M3 acceptance, set `PARLEY_PROVIDERS=real` and configure the five voice-provider variables above. Set `ANTHROPIC_MODEL` to your Haiku model. The simulation uses voice API credits in real mode. For a free smoke test, use `PARLEY_PROVIDERS=fake`.
4. Start the gateway and dashboard, then run the simulator from a second terminal.

```zsh
pnpm dev
```

```zsh
pnpm phone:sim
open http://127.0.0.1:3100/calls
pnpm measure:m3 --mode real
```

`pnpm phone:sim` pins the calendar date to Wednesday 2026-12-09, so the gateway needs `PARLEY_BENCH=true` in `.env`. Pass `--calendar-date today` to use the real date instead.

The simulator waits for the disclosure and greeting to play, streams `sim/audio/haircut-request.wav`, acknowledges playback marks, then prints the saved call's local URL. The clip was generated with macOS `say`. The call is listed as `phone`, with a masked synthetic caller number and an audio player on the call detail page. Use `--mode fake` for measurements after a fake run. Phone results go to `results/m3-phone-turns-TIMESTAMP.json`.

Local WAV files are private to the user running the gateway and are gitignored. `RECORDINGS_DIR` is relative to the repo root unless set to an absolute path. To use S3-compatible storage, select `PARLEY_RECORDINGS=s3` and set `S3_ENDPOINT`, `S3_BUCKET`, `S3_REGION`, `S3_ACCESS_KEY_ID`, and `S3_SECRET_ACCESS_KEY`. Both the gateway and the dashboard use this configuration. `MAX_CALL_SECONDS` defaults to 300 and includes the short goodbye.

### Optional Twilio setup — needs a paid Twilio account

A real phone call and Fly.io deployment are out of scope. These steps require an owned, voice-capable number on a paid account. See [ADR 0004](docs/adr/0004-phone-line-local.md).

1. Download the Apple Silicon `cloudflared` binary using [Cloudflare's macOS instructions](https://developers.cloudflare.com/tunnel/downloads/). Start a quick tunnel to the local gateway and keep the terminal open.

```zsh
cloudflared tunnel --url http://localhost:8788
```

2. Set `PUBLIC_BASE_URL` in `.env` to the printed HTTPS origin. Set `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_PHONE_NUMBER`, and `TWILIO_STREAM_TOKEN_SECRET`. Keep `PARLEY_SMS=fake` and start or restart `pnpm dev`.
3. Link the owned number to the new tunnel URL. The quick tunnel URL changes on restart.

```zsh
pnpm phone:link
```

4. Call the linked number and find the call and recording at `http://127.0.0.1:3100/calls`. Stop the quick tunnel after testing.

## Run the simulator

The quickest path is one command. It starts a bench gateway on port 18788 with `PARLEY_BENCH=true`, replays every scenario in fake mode, scores the run and stops the gateway:

```zsh
cd sim
uv sync
cd ..
pnpm bench --run-id local-fake
```

Runs start the benchmark calendar at 10 AM on Wednesday 2026-12-09 in the tenant’s time zone. Set `PARLEY_CALENDAR_TIME` in HH:MM to pin another start time. The calendar advances with elapsed gateway time, while latency timings use the real clock. Use `--calendar-date YYYY-MM-DD` for another date or `--calendar-date today` for the real clock. Both results files record `calendar_date` and `calendar_time`.

To drive a gateway you started yourself, start it with `PARLEY_PROVIDERS=fake`, `PARLEY_SMS=fake` and `PARLEY_BENCH=true`. Set `TWILIO_STREAM_TOKEN_SECRET` in the repo-root `.env` as described above. In another terminal, run:

```zsh
cd sim
uv run parley-sim run --mode fake --scenarios all --run-id local-fake-2
cd ..
pnpm bench:report --run local-fake-2
```

The simulator writes `results/m4-sim-local-fake.json`, and the scorer joins recorded simulator CallSids to Postgres and writes `results/m4-bench-local-fake.json`. A nonpassing scenario makes scoring exit nonzero. Use a fresh run ID for each replay. Each call gets an isolated copy of the demo business data, with an occupied slot for the corresponding scenario.

Real-provider runs use existing credits with approval. After setting `PARLEY_PROVIDERS=real` and `PARLEY_BENCH=true` and restarting the gateway, run the simulator with `--mode real --max-calls N --run-id RUN_ID`. The hard cap is 40 and replays use committed caller WAVs in both modes. See the [simulator README](sim/README.md) for scenario selection and optional caller clip generation.

The [latency round](docs/adr/0006-latency-round.md) adds stages for the turn decision, model dispatch, first text and TTS release. New reports include separate tool model and execution times and split turn latency by tool usage. Earlier reports still render with their original waterfall. [Latency round 2](docs/adr/0008-latency-round-2.md) tags each turn as a templated or model answer. Reports add turn latency by path (templated, model after a tool, no tool) and the prompt cache hit rate; older reports render without them. The [variance round](docs/adr/0009-real-run-variance.md) adds time to answer: from the end of the caller's speech to the first audio of the actual answer, not the filler or a "let me check" line. The report shows it overall and by path. It also scores "offered an alternative" from the tool-backed times the agent spoke, with the old wording match kept for older calls.

To publish a real run, review and commit its JSON report before running:

```zsh
pnpm bench:md
```

This generates `BENCHMARKS.md` and a waterfall SVG for each committed real report. Fake runs stay local or in CI artifacts. See [ADR 0005](docs/adr/0005-simulator-and-benchmarks.md).

## Retention and deletion

Each business keeps calls for `retention_days` (default 30). To see what would be purged, and then purge it:

```
pnpm retention:run --dry-run
pnpm retention:run
```

The run deletes older calls with their transcripts, recordings (rows and files) and texts, and bookings that have already ended. Each business gets one audit row with the counts. Owners can also delete a single call from its page. See [docs/retention.md](docs/retention.md). Recording consent is covered in [docs/consent.md](docs/consent.md) (not legal advice).

## Billing (Stripe test mode only)

With the `STRIPE_*` variables empty (the default), billing uses a fake provider: **Billing → Upgrade to pro** opens a local fake checkout that marks the business as pro, with an audit row. To try Stripe's own test checkout, set `STRIPE_SECRET_KEY` to a test key (`sk_test_...`), `STRIPE_PRICE_ID_PRO` to a test price and, for the webhook at `/api/stripe/webhook`, `STRIPE_WEBHOOK_SECRET`. The web app refuses to start with a live key. Call minutes per month are shown on the Billing page and not sent to Stripe.

## Load test (capacity)

```
pnpm load --run-id LOAD_RUN_ID
```

This starts a bench gateway with fake providers on port 18789 and drives synthetic phone callers over the Twilio media protocol in real time. It steps through 1, 5, 10, 20, 40, 60, 80 and 100 concurrent calls, three turns each, and writes `results/m6-load-LOAD_RUN_ID.json`. That file records:

- calls completed and failed;
- turn latency p50 and p95;
- event-loop lag, CPU and memory per step;
- your machine and the commit.

Capacity is the highest step with no failed call, p95 within 250 ms of the 1-call step, and event-loop lag p99 at most 50 ms ([ADR 0011](docs/adr/0011-pilot-hardening.md)). If every step passes, the result is a lower bound: the JSON sets `capacity_is_lower_bound: true` and `BENCHMARKS.md` says "at least N concurrent calls". Add higher steps (`--steps 1,50,100,150,200`) to find the actual limit.

It measures the gateway alone, not provider rate limits or real telephony. A run id that already has a results file is refused before anything starts. `--steps 1,5,10` and `--turns 2` shorten the run. Commit the JSON from your own machine, then run `pnpm bench:md` to fill the capacity section of [BENCHMARKS.md](BENCHMARKS.md).

The committed result is `load-m6`: **150 concurrent calls** on Apple M2 (8 cores, 8 GB), with fake providers. At 200 calls, turn latency p95 rose to 936 ms, over the 709 ms limit. This is the gateway alone on one machine, not provider rate limits or real telephony. `MAX_CONCURRENT_CALLS` stays 20.

## Observability and status

```
pnpm obs:up
open http://localhost:3300
pnpm obs:down
```

- **The stack:** `pnpm obs:up` starts an OpenTelemetry collector (127.0.0.1:14317 and 14318), Prometheus (9091), Tempo (3201) and Grafana (3300), with a provisioned "Parley gateway" dashboard: turn latency by stage, active calls, failures, voicemails, transfers and drains.
- **Exporting:** start the gateway with `OTEL_ENABLED=true` to export spans and metrics. They carry ids and stages only, never caller words or numbers.
- **Stopping:** `pnpm obs:down` stops the four containers and leaves Postgres running.
- **Status page:** `http://localhost:3100/status` is public, with no login. It shows whether the gateway is ready or draining, the active call count, and when the last bench and load reports were committed.
- **Draining:** stopping the gateway (Ctrl+C or SIGTERM) drains it. New phone calls go to voicemail, browser sessions are refused, and active calls get `DRAIN_TIMEOUT_MS` (30 s) before a goodbye line. A second Ctrl+C exits at once.

## Scripts

| Command | What it does |
| --- | --- |
| `pnpm dev` | Runs the gateway and the web app together |
| `pnpm check` | Biome lint and format check, typecheck, all TypeScript tests |
| `pnpm test` | All TypeScript tests (DB tests need `pnpm db:up`) |
| `pnpm build` | Production build of the web app |
| `pnpm format` | Format and fix with Biome |
| `pnpm db:up` / `pnpm db:down` | Start or stop Postgres in Docker |
| `pnpm db:migrate` | Apply SQL migrations |
| `pnpm db:seed` | Create the demo tenant, and the demo owner when `DEMO_OWNER_PASSWORD` is set (safe to repeat) |
| `pnpm user:create --tenant TENANT_ID --email EMAIL --role owner` | Create a dashboard user; the password comes from stdin |
| `pnpm retention:run [--dry-run]` | Purge calls older than each business's retention period |
| `pnpm measure:m1` | Export stored agent timings for `--channel browser\|phone\|all` (default all) |
| `pnpm measure:m3` | Export stored phone-channel timings |
| `pnpm phone:sim` | Run a local Twilio media simulation with the speech fixture |
| `pnpm phone:link` | Point an owned Twilio number at the configured webhook (paid account) |
| `pnpm bench --run-id RUN_ID` | Start a bench gateway, replay all scenarios (fake by default) and score them |
| `pnpm load --run-id RUN_ID` | Step synthetic phone callers up against a fake-provider gateway and record capacity |
| `pnpm obs:up` / `pnpm obs:down` | Start or stop the local collector, Prometheus, Tempo and Grafana |
| `pnpm bench:report --run RUN_ID` | Score a saved simulator run against Postgres |
| `pnpm bench:md` | Regenerate benchmarks and charts from committed real reports |
| `pnpm sim:voices --dry-run` | Count caller TTS characters needed for missing WAVs |

## Ports

Parley avoids common default ports so it can run beside other local stacks. It never binds 5432, 3000, 6379, 9090, 3200, 4317 or 4318.

| Service | Host port |
| --- | --- |
| Postgres | 5433 |
| Gateway | 8788 |
| Web | 3100 |
| Redis (reserved) | 6380 |
| OTel collector (`pnpm obs:up`) | 14317, 14318 |
| Grafana (`pnpm obs:up`) | 3300 |
| Prometheus (`pnpm obs:up`) | 9091 |
| Tempo (`pnpm obs:up`) | 3201 |
| Bench gateway (`pnpm bench`) | 18788 |
| Load gateway (`pnpm load`) | 18789 |

## Repo layout

| Path | What |
| --- | --- |
| `apps/gateway` | Fastify media gateway: voice sessions, tools, providers, measurement |
| `apps/web` | Next.js app: `/talk` voice demo and the `/calls` and `/bookings` dashboard |
| `packages/shared` | Wire protocol, tool input schemas, business config, time-zone helpers |
| `packages/db` | Drizzle schema, SQL migrations, seed, dashboard queries |
| `sim` | Python call simulator (`parley-sim`) |
| `infra` | Docker Compose for local Postgres |
| `results` | Raw benchmark JSON; every published number must have a file here |
| `docs/adr` | Architecture decision records |

## For coding agents

Read [AGENTS.md](AGENTS.md) first. It holds the architecture, the latency model, the milestone plan and the standing rules.

## License

MIT. See [LICENSE](LICENSE).

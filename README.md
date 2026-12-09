# Parley

Parley is a real-time voice receptionist that answers callers, checks availability, books appointments and stops speaking when interrupted. It completed 20/20 scripted scenarios on real providers and handled 150 concurrent simulated calls on fake providers with 0 failures and 508 ms p95 turn latency. Parley was built at zero cost with fake providers by default, and every measured number comes from a committed results file.

## Results

| Metric | Value | Run |
| --- | --- | --- |
| Task success | 20/20 scripted scenarios | real-08 |
| Time to first audio, p50 / p95 | 1891 ms / 2910 ms (n = 42) | real-08 |
| Time to answer, p50 / p95 | 2454 ms / 10226 ms (n = 42) | real-08 |
| Barge-in latency, p50 | 1380 ms (n = 4) | real-08 |
| Capacity | 150 concurrent simulated calls on Apple M2, fake providers | load-m6 |
| Turn latency, p95 at 150 calls | 508 ms | load-m6 |
| Failed calls at 150 calls | 0 of 150 | load-m6 |

Time to first audio missed both latency goals (p50 800 ms and p95 1500 ms). [ADR 0012](docs/adr/0012-latency-round-3.md#outcome-after-fixes-real-08)

Real-08 used Deepgram ASR, Anthropic Claude Haiku 5.5 and Deepgram Aura TTS with simulated callers on the local phone transport. Both timings start when the caller finishes speaking: time to first audio includes a filler line, while time to answer ends when the gateway sends the first audio frame of the actual answer.

Source files: [real-08][real] · [load-m6][load] · [All benchmark runs](BENCHMARKS.md)

## Architecture

```mermaid
flowchart LR
  caller["Browser or phone simulator"] --> gw["Fastify gateway"]
  gw --> asr["Deepgram nova-3 ASR"]
  asr --> eot["End-of-turn gate"]
  eot --> llm["Claude Haiku"]
  llm --> answer{"Template or model text"}
  answer --> tts["Deepgram Aura TTS"]
  tts --> out["Caller"]
  gw --- pg[("Postgres with row-level security")]
  pg --- dash["Next.js dashboard"]
  gw -.-> otel["OpenTelemetry"]
```

The model can call `check_availability`, `book_appointment`, `transfer_to_human` and `leave_voicemail`. [Architecture](docs/architecture.md)

## How it works

- **Turn taking.** The gateway waits on incomplete phrases such as a partial phone number and stops playback when it detects confirmed words during an interruption. [ADR 0002](docs/adr/0002-voice-loop.md) · [ADR 0012](docs/adr/0012-latency-round-3.md)
- **Overlapping the model with the caller.** When a phrase sounds complete, the gateway can start a model request and buffer its output until the turn is confirmed. Each tool can run as soon as its arguments arrive in full. [ADR 0012](docs/adr/0012-latency-round-3.md)
- **Templated answers.** The gateway speaks an unambiguous availability result from a template, saving a second model request. [ADR 0008](docs/adr/0008-latency-round-2.md)
- **Measuring turns.** The simulator replays callers with pauses, noise and interruptions over the phone protocol, and the scorer joins each call to its stored timestamps. [ADR 0005](docs/adr/0005-simulator-and-benchmarks.md)
- **Multi-tenant data.** Postgres enforces row-level security for the app role on every tenant table. The service masks personal data, records an audit log, enforces retention and plays a recording disclosure. [ADR 0010](docs/adr/0010-tenancy-and-compliance.md)
- **Pilot hardening.** On a provider disconnect, the gateway reconnects or plays a fallback line and offers voicemail. It drains active calls on restart and routes overflow to voicemail. [ADR 0011](docs/adr/0011-pilot-hardening.md)

## Quick start

Needs Docker Desktop, Node.js 22 or newer with corepack, and [uv](https://docs.astral.sh/uv/) for the simulator. From the repo root:

```sh
cp -n .env.example .env
corepack enable
pnpm install
pnpm db:up
pnpm db:migrate
pnpm db:seed
pnpm dev
```

Set `DEMO_OWNER_PASSWORD` (12 characters or more) in `.env` before `pnpm db:seed` to create the demo login `owner@demo-barbershop.test`. Then open `http://127.0.0.1:3100`, log in and try the voice demo at `/talk`. Everything runs on deterministic fake providers by default, at no cost. To stream a synthetic phone call through the gateway, set `TWILIO_STREAM_TOKEN_SECRET` and `PARLEY_BENCH=true` in `.env`, restart `pnpm dev`, and in a second terminal run:

```sh
pnpm phone:sim
```

## Reproduce

For real-08, start the gateway on port 18788 with `PARLEY_BENCH=true`, `PARLEY_PROVIDERS=real`, and Deepgram and Anthropic keys. Real providers cost money. Run these commands from the repository root with fresh run IDs to preserve the published files. [Provider and simulator setup](docs/guide.md#run-the-simulator)

```sh
(cd sim && GATEWAY_PORT=18788 uv run parley-sim run --mode real --scenarios all --run-id real-08-replay --max-calls 20 --calendar-date 2026-12-09)
pnpm bench:report --run real-08-replay
```

The load test starts its own gateway and uses free fake providers.

```sh
pnpm load --run-id load-m6-replay --steps 1,25,50,100,150,200,300
```

## Status

| Milestone | What it added | Result file |
| --- | --- | --- |
| M0 | Workspace, gateway, dashboard and local database | — |
| M1 | Browser voice loop and interruption handling | — |
| M2 | Availability, booking and simulated SMS | — |
| M3 | Local phone transport and stereo recordings | — |
| M4 | Scripted caller simulator and latency reports | [Real-provider report][real] |
| M5 | Tenant isolation, retention, audit log and test billing | — |
| M6 | Transfer, voicemail, graceful drain and capacity testing | [Load report][load] |

[Release notes for v0.1.0](docs/release-notes-v0.1.0.md)

## Limits

- **No real phone call was made** because the Twilio trial blocked Media Streams and had no owned number, so phone traffic was simulated locally and transfer was tested only in unit tests. [ADR 0004](docs/adr/0004-phone-line-local.md) · [ADR 0011](docs/adr/0011-pilot-hardening.md)
- The project has no hosted deployment, public status page, alerting or paging. [ADR 0011](docs/adr/0011-pilot-hardening.md)
- Real-08 missed both first-audio goals, measuring 1891 ms at p50 and 2910 ms at p95. [ADR 0012](docs/adr/0012-latency-round-3.md#outcome-after-fixes-real-08)
- Barge-in p50 rose from 1082 ms in real-06 to 1380 ms in real-08 (n = 4), above the 200 ms goal. [ADR 0012](docs/adr/0012-latency-round-3.md#outcome-after-fixes-real-08)
- Real-08 time to answer reached 10226 ms at p95 and 22322 ms at maximum. [ADR 0012](docs/adr/0012-latency-round-3.md#outcome-after-fixes-real-08)
- SMS confirmations are stored locally and billing accepts only Stripe test keys. [ADR 0003](docs/adr/0003-tools-and-bookings.md) · [ADR 0010](docs/adr/0010-tenancy-and-compliance.md)
- The fake-provider load test excludes provider rate limits, network latency and real telephony, so the default concurrency cap stays at 20. [ADR 0011](docs/adr/0011-pilot-hardening.md)

## Docs

- [docs/guide.md](docs/guide.md): setup, real providers, the phone pipeline, simulator, retention, billing, load test, observability, scripts, ports and repo layout
- [docs/architecture.md](docs/architecture.md): the system as built
- [docs/adr](docs/adr): architecture decision records
- [BENCHMARKS.md](BENCHMARKS.md): every benchmark run
- [CHANGELOG.md](CHANGELOG.md) and [release notes for v0.1.0](docs/release-notes-v0.1.0.md)
- [AGENTS.md](AGENTS.md): contributor guide

## License

MIT. See [LICENSE](LICENSE).

[real]: results/m4-bench-real-08.json
[load]: results/m6-load-load-m6.json

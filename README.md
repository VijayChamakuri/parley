# Parley

A real-time, multi-tenant AI voice receptionist that answers callers, checks availability, books appointments, and stops speaking when interrupted.

## Results

| Metric | Value | Baseline and conditions | Source |
| --- | --- | --- | --- |
| Task success | 20/20 (`n = 20` scripted scenarios) | Real providers (`deepgram` ASR, `anthropic (claude-haiku-5-5)`, `deepgram-aura (aura-2-thalia-en)` TTS); 1 call at a time replaying caller audio through the local phone simulator (not a live phone call); calendar pinned to `2026-12-09` at `10:00`; host hardware not recorded in report; baseline is passing all 20 scenarios | [m4-bench-real-08.json](results/m4-bench-real-08.json) |
| Turn latency (p95 at 150 calls) | 508 ms (`p95`, `n = 450` turns) | Deterministic fake ASR, LLM, and TTS on Apple M2 (8 cores, 8 GB, Node v24.19.0), 150 concurrent simulated calls (3 turns/call) over local phone transport; 1-call baseline p95 is 459 ms (`n = 3`), pass threshold ≤ +250 ms over baseline; gateway only, excludes real provider latency, rate limits, and telephony | [m6-load-load-m6.json](results/m6-load-load-m6.json) |
| Capacity | 150 concurrent simulated calls (0 of 150 failed) | Deterministic fake ASR, LLM, and TTS on Apple M2 (8 cores, 8 GB, Node v24.19.0), stepped concurrency (`1, 25, 50, 100, 150, 200`), 3 turns/call (`n = 450` at 150 calls); thresholds: 0 failed, p95 ≤ +250 ms over 1-call baseline (459 ms, `n = 3`), event-loop lag p99 ≤ 50 ms (measured 14.42 ms); 200-call step failed `turn_latency_p95` (936 ms, `n = 600`); gateway only | [m6-load-load-m6.json](results/m6-load-load-m6.json) |

All committed runs, including real-provider turn, answer, and barge-in latencies, are in [BENCHMARKS.md](BENCHMARKS.md).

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

Set `DEMO_OWNER_PASSWORD` (12 characters or more) in `.env` before `pnpm db:seed` to create the local login `owner@demo-barbershop.test`. Open `http://127.0.0.1:3100`, log in, and use the local browser voice page at `/talk`. Everything runs on deterministic fake providers by default at no cost. To stream a synthetic phone call through the gateway, set `TWILIO_STREAM_TOKEN_SECRET` and `PARLEY_BENCH=true` in `.env`, restart `pnpm dev`, and in a second terminal run:

```sh
pnpm phone:sim
```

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

## Reproduce

For `real-08`, start the gateway on port 18788 with `PARLEY_BENCH=true`, `PARLEY_PROVIDERS=real`, and Deepgram and Anthropic keys. Real providers cost money. Use fresh run IDs to preserve committed files. [Provider and simulator setup](docs/guide.md#run-the-simulator)

```sh
(cd sim && GATEWAY_PORT=18788 uv run parley-sim run --mode real --scenarios all --run-id real-08-replay --max-calls 20 --calendar-date 2026-12-09)
pnpm bench:report --run real-08-replay
```

The load test starts its own gateway and uses free fake providers:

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
| M4 | Scripted caller simulator and latency reports | [m4-bench-real-08.json](results/m4-bench-real-08.json) |
| M5 | Tenant isolation, retention, audit log and test billing | — |
| M6 | Transfer, voicemail, graceful drain and capacity testing | [m6-load-load-m6.json](results/m6-load-load-m6.json) |

[Release notes for v0.1.0](docs/release-notes-v0.1.0.md)

## Docs

- [docs/guide.md](docs/guide.md): setup, real providers, the phone pipeline, simulator, retention, billing, load test, observability, scripts, ports and repo layout
- [docs/architecture.md](docs/architecture.md): the system as built
- [docs/adr](docs/adr): architecture decision records
- [BENCHMARKS.md](BENCHMARKS.md): every benchmark run
- [results/README.md](results/README.md): committed raw result files and rules
- [CHANGELOG.md](CHANGELOG.md) and [release notes for v0.1.0](docs/release-notes-v0.1.0.md)
- [CONTRIBUTING.md](CONTRIBUTING.md): contributor guide

## License

MIT. See [LICENSE](LICENSE).

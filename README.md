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

For the full system and how it differs from the original design, see [docs/architecture.md](docs/architecture.md).

What is hard about it:

- **Turn taking.** The gateway must decide when the caller has finished without cutting off a pause, and stop playback when the caller talks over it without stopping on noise or stale events. Barge-in needs confirmed words, and an end-of-turn gate holds incomplete phrases such as a half-spoken phone number. See [ADR 0002](docs/adr/0002-voice-loop.md) and [ADR 0012](docs/adr/0012-latency-round-3.md).
- **Overlapping the model with the caller.** A model request can start speculatively at a complete-sounding final and stay buffered until the turn is confirmed, and a tool starts as soon as its block is complete. See [ADR 0012](docs/adr/0012-latency-round-3.md).
- **Templated availability answers.** An unambiguous availability result is spoken as a deterministic sentence, skipping a second model round. See [ADR 0008](docs/adr/0008-latency-round-2.md).
- **Measuring it honestly.** Every turn stores its timestamps, and a Python simulator replays 20 scripted callers with pauses, noise and interruptions over the phone protocol; reports and charts are generated only from committed JSON. See [ADR 0005](docs/adr/0005-simulator-and-benchmarks.md).
- **Multi-tenant data.** Postgres row-level security is forced on every tenant table and the app role cannot bypass it, with PII masking, an audit log, retention and a recording disclosure. See [ADR 0010](docs/adr/0010-tenancy-and-compliance.md).
- **Pilot hardening.** Provider drops reconnect or fall back to a spoken line and voicemail, a restart drains active calls, and a capacity cap sends overflow to voicemail. See [ADR 0011](docs/adr/0011-pilot-hardening.md).

## Limitations

- **No real phone call was made.** Calls are simulated over the Media Streams protocol because the Twilio trial blocks Stream and has no owned number; a real call needs a paid account. The Twilio transfer is unit-tested only. ([ADR 0004](docs/adr/0004-phone-line-local.md), [ADR 0011](docs/adr/0011-pilot-hardening.md))
- **No hosted deployment.** There was no deploy, and there is no hosted status page, alerting or paging. ([ADR 0011](docs/adr/0011-pilot-hardening.md))
- **Latency goals are not met.** Real-08 time to first audio p50 is 1891 ms against the 800 ms goal, and p95 is 2910 ms against the 1500 ms goal. ([ADR 0012](docs/adr/0012-latency-round-3.md#outcome-after-fixes-real-08))
- **Barge-in is slow.** Real-08 barge-in p50 is 1380 ms (n = 4), slower than real-06's 1082 ms and far above the 200 ms goal. ([ADR 0012](docs/adr/0012-latency-round-3.md#outcome-after-fixes-real-08))
- **Answer latency tail.** Real-08 time to answer p95 is 10226 ms and the maximum is 22322 ms. ([ADR 0012](docs/adr/0012-latency-round-3.md#outcome-after-fixes-real-08))
- **Fake SMS and Stripe test mode only.** Texts are recorded, not sent, and billing refuses any key that is not a Stripe test key. ([ADR 0003](docs/adr/0003-tools-and-bookings.md), [ADR 0010](docs/adr/0010-tenancy-and-compliance.md))
- **Capacity was measured with fake providers only.** It says nothing about provider rate limits, provider latency, network or real telephony, so `MAX_CONCURRENT_CALLS` stays 20. ([ADR 0011](docs/adr/0011-pilot-hardening.md))

## Quick start

Needs Docker Desktop, Node.js 22 or newer with corepack, and [uv](https://docs.astral.sh/uv/) for the simulator. From the repo root:

```
cp -n .env.example .env
corepack enable
pnpm install
pnpm db:up
pnpm db:migrate
pnpm db:seed
pnpm dev
```

Set `DEMO_OWNER_PASSWORD` (12 characters or more) in `.env` before `pnpm db:seed` to create the demo login `owner@demo-barbershop.test`. Then open `http://127.0.0.1:3100`, log in and try the voice demo at `/talk`. Everything runs on deterministic fake providers by default, at no cost. To stream a synthetic phone call through the gateway, set `TWILIO_STREAM_TOKEN_SECRET` and `PARLEY_BENCH=true` in `.env`, restart `pnpm dev`, and in a second terminal run:

```
pnpm phone:sim
```

## Docs

- [docs/guide.md](docs/guide.md): setup, real providers, the phone pipeline, simulator, retention, billing, load test, observability, scripts, ports and repo layout
- [docs/architecture.md](docs/architecture.md): the system as built
- [docs/adr](docs/adr): architecture decision records
- [BENCHMARKS.md](BENCHMARKS.md): every benchmark run
- [CHANGELOG.md](CHANGELOG.md) and [release notes for v0.1.0](docs/release-notes-v0.1.0.md)
- [AGENTS.md](AGENTS.md): contributor guide

## License

MIT. See [LICENSE](LICENSE).

# Changelog

## 0.1.0 (2026-12-08)

First release.

### Shipped

- **Voice loop.** Browser mic to the gateway over WebSocket, streaming ASR, an end-of-turn gate, a streaming LLM and TTS that starts on the first sentence, barge-in on confirmed words, and five stored timestamps per agent turn. ([ADR 0002](docs/adr/0002-voice-loop.md))
- **Tools and booking.** `check_availability`, `book_appointment` and an SMS confirmation (recorded, not sent, by default), with idempotency keys and a Postgres exclusion constraint against double booking. Deepgram Aura is the default real voice. ([ADR 0003](docs/adr/0003-tools-and-bookings.md), [ADR 0007](docs/adr/0007-deepgram-aura-tts.md))
- **Simulated phone path.** Twilio Media Streams at 8 kHz mu-law with a recording disclosure, Twilio marks and clear on barge-in, and stereo WAV recordings, driven locally by `pnpm phone:sim`. ([ADR 0004](docs/adr/0004-phone-line-local.md))
- **Dashboard.** Next.js pages for calls, transcripts with per-turn latency, recordings, bookings, texts, the audit log and billing. ([ADR 0003](docs/adr/0003-tools-and-bookings.md), [ADR 0010](docs/adr/0010-tenancy-and-compliance.md))
- **Multi-tenant Postgres with row-level security.** Logins, an app role that cannot bypass forced RLS, generated isolation tests, PII masking, an audit log, retention and deletion, a per-business disclosure and Stripe test-mode billing. ([ADR 0010](docs/adr/0010-tenancy-and-compliance.md))
- **Simulator and benchmarks.** A Python simulator replays 20 scripted callers with pauses, noise and interruptions; CI scores them with fake providers, and BENCHMARKS.md is generated from committed real reports. ([ADR 0005](docs/adr/0005-simulator-and-benchmarks.md))
- **Pilot hardening and load test.** Warm transfer, voicemail, provider reconnect and fallback, graceful drain, a concurrency cap, OpenTelemetry dashboards, a local status page and `pnpm load`. ([ADR 0011](docs/adr/0011-pilot-hardening.md))
- **Three latency rounds.** Stage timings and early TTS; templated availability answers and prompt caching; speculative model requests, early tool execution and end-of-turn tuning, with a variance round between them. ([ADR 0006](docs/adr/0006-latency-round.md), [ADR 0008](docs/adr/0008-latency-round-2.md), [ADR 0009](docs/adr/0009-real-run-variance.md), [ADR 0012](docs/adr/0012-latency-round-3.md))

### Results

| Metric | Value | Source |
| --- | --- | --- |
| Task success, real-08 | 20/20 scripted scenarios | [results/m4-bench-real-08.json](results/m4-bench-real-08.json) |
| Time to first audio p50 / p95, real-08 | 1891 ms / 2910 ms (n = 42) | [results/m4-bench-real-08.json](results/m4-bench-real-08.json) |
| Time to answer p50 / p95, real-08 | 2454 ms / 10226 ms (n = 42) | [results/m4-bench-real-08.json](results/m4-bench-real-08.json) |
| Capacity, load-m6 | 150 concurrent simulated calls on Apple M2, fake providers | [results/m6-load-load-m6.json](results/m6-load-load-m6.json) |

See [docs/release-notes-v0.1.0.md](docs/release-notes-v0.1.0.md) for the limitations.

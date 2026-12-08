# Parley portfolio notes

## Summary

Parley is a real-time AI voice receptionist for small service businesses. A caller talks to it in the browser or over a simulated Twilio phone stream; it transcribes with Deepgram, reasons and calls booking tools with Anthropic's Claude Haiku, and answers with Deepgram Aura. The hard parts are turn taking and latency: deciding when a caller has finished, stopping playback on an interruption, and overlapping the model with the caller through speculative requests, early tool execution and templated answers. A Python simulator replays 20 scripted callers with pauses, noise and interruptions, and only numbers backed by committed JSON are published. The latest run passed 20/20 with simulated callers, but time to first audio p50 is 1891 ms, above the 800 ms goal. Postgres row-level security isolates tenants, and everything ran at zero cost.

## Resume bullets

- Built a real-time voice receptionist in TypeScript that passed 20/20 scripted booking scenarios with simulated callers on real ASR, LLM and TTS providers.
- Reduced median time to answer from 4784 ms to 2454 ms across latency rounds adding speculative model requests, early tool execution and templated answers, measured on simulated calls.
- Load-tested the multi-tenant gateway to 150 concurrent simulated calls on a Mac with fake providers, and hardened it with row-level security, graceful drain and voicemail fallback.

## Numbers and sources

- 20 scripted callers and 20/20 scenarios passed: [results/m4-bench-real-08.json](../results/m4-bench-real-08.json) (`summary.task_success`).
- 1891 ms time to first audio p50: [results/m4-bench-real-08.json](../results/m4-bench-real-08.json) (`summary.turn_latency_ms.p50`).
- 800 ms goal: the latency definitions in [AGENTS.md](../AGENTS.md), restated in the [ADR 0012 outcome after fixes](adr/0012-latency-round-3.md#outcome-after-fixes-real-08).
- 4784 ms to 2454 ms median time to answer: [results/m4-bench-real-06.json](../results/m4-bench-real-06.json) and [results/m4-bench-real-08.json](../results/m4-bench-real-08.json) (`summary.answer_latency_ms.p50`).
- 150 concurrent simulated calls: [results/m6-load-load-m6.json](../results/m6-load-load-m6.json) (`capacity.concurrent_calls`).

## Likely interview questions

**Why does Parley need its own end-of-turn gate?**
Deepgram's `speech_final` sometimes never arrived, so a turn waited for the `UtteranceEnd` fallback, and the ASR stage took far longer on those turns ([ADR 0002](adr/0002-voice-loop.md)). The gate arms a timer on each final and ends the turn on whichever trigger comes first. After real-07, it also holds incomplete phrases, such as a phone number split across two finals, for a longer continuation window ([ADR 0012](adr/0012-latency-round-3.md)).

**Why speak templated answers instead of letting the model answer?**
An availability turn needed a second model round after the tool returned, and that round was the largest remaining cost on those turns ([ADR 0008](adr/0008-latency-round-2.md)). When the result is unambiguous, the gateway speaks a deterministic sentence built from it and appends exactly that text to the history, so the next model turn sees a normal conversation. Every ambiguous case keeps the model round, and one flag restores the old behavior.

**Why were the latency goals missed?**
The real-06 baseline already spent 622 ms p50 from speech end to the turn decision and 1280 ms p50 from model request to first text, together more than the 800 ms goal before any audio is synthesized ([ADR 0012](adr/0012-latency-round-3.md)). Speculation, early tools and templates improved the tail and the median time to answer, but real-08 time to first audio was still 1891 ms p50 and 2910 ms p95. Latency round 3 is closed with the goals not met.

**How is tenant isolation enforced and tested?**
Every tenant table has row-level security enabled and forced, and the gateway and dashboard connect as `parley_app`, a role without BYPASSRLS; with no tenant set, every tenant table returns zero rows ([ADR 0010](adr/0010-tenancy-and-compliance.md)). Queries keep their own `tenant_id` filters too, so RLS is the backstop rather than the only check. An isolation suite runs as the app role, including checks that it cannot update or delete the append-only audit history.

**What would change for production?**
A real call needs a paid Twilio account, and the Twilio transfer has only been unit-tested ([ADR 0004](adr/0004-phone-line-local.md), [ADR 0011](adr/0011-pilot-hardening.md)). The capacity result covers the gateway with fake providers, so a pilot's limit is the lower of that and the providers' concurrency limits, and there is no hosted status page, alerting or voicemail notification yet. A hosted database's migration role also needs superuser or BYPASSRLS for the login and phone lookups to work ([ADR 0010](adr/0010-tenancy-and-compliance.md)).

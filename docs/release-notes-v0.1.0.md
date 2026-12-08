# Parley v0.1.0 release notes

Released 2026-12-08.

Parley is a real-time AI voice receptionist for small service businesses. It answers a caller in the browser or over a simulated Twilio Media Streams phone line, checks availability and books appointments through tools, stops talking when the caller interrupts, and keeps each business's data isolated with Postgres row-level security. Fake providers are the default, so tests and CI run at no cost, and a Python simulator scores every change against 20 scripted callers.

## Results

| Metric | Value | Source |
| --- | --- | --- |
| Task success, real-08 | 20/20 scripted scenarios | [results/m4-bench-real-08.json](../results/m4-bench-real-08.json) |
| Time to first audio p50 / p95, real-08 | 1891 ms / 2910 ms (n = 42) | [results/m4-bench-real-08.json](../results/m4-bench-real-08.json) |
| Time to answer p50 / p95, real-08 | 2454 ms / 10226 ms (n = 42) | [results/m4-bench-real-08.json](../results/m4-bench-real-08.json) |
| Barge-in latency p50, real-08 | 1380 ms (n = 4) | [results/m4-bench-real-08.json](../results/m4-bench-real-08.json) |
| Capacity, load-m6 | 150 concurrent simulated calls on Apple M2, fake providers | [results/m6-load-load-m6.json](../results/m6-load-load-m6.json) |
| Turn latency p95 at 150 calls, load-m6 | 508 ms | [results/m6-load-load-m6.json](../results/m6-load-load-m6.json) |
| Failed calls at 150 calls, load-m6 | 0 of 150 | [results/m6-load-load-m6.json](../results/m6-load-load-m6.json) |

Real-08 used Deepgram ASR, Anthropic Claude Haiku 5.5 and Deepgram Aura TTS against simulated callers. Every run is in [BENCHMARKS.md](../BENCHMARKS.md), and the full change list is in the [CHANGELOG](../CHANGELOG.md).

## Limitations

- **No real phone call was made.** Calls are simulated over the Media Streams protocol because the Twilio trial blocks Stream and has no owned number; a real call needs a paid account. The Twilio transfer is unit-tested only. ([ADR 0004](adr/0004-phone-line-local.md), [ADR 0011](adr/0011-pilot-hardening.md))
- **No hosted deployment.** There was no deploy, and there is no hosted status page, alerting or paging. ([ADR 0011](adr/0011-pilot-hardening.md))
- **Latency goals are not met.** Real-08 time to first audio p50 is 1891 ms against the 800 ms goal, and p95 is 2910 ms against the 1500 ms goal. ([ADR 0012](adr/0012-latency-round-3.md#outcome-after-fixes-real-08))
- **Barge-in is slow.** Real-08 barge-in p50 is 1380 ms (n = 4), slower than real-06's 1082 ms and far above the 200 ms goal. ([ADR 0012](adr/0012-latency-round-3.md#outcome-after-fixes-real-08))
- **Answer latency tail.** Real-08 time to answer p95 is 10226 ms and the maximum is 22322 ms. ([ADR 0012](adr/0012-latency-round-3.md#outcome-after-fixes-real-08))
- **Fake SMS and Stripe test mode only.** Texts are recorded, not sent, and billing refuses any key that is not a Stripe test key. ([ADR 0003](adr/0003-tools-and-bookings.md), [ADR 0010](adr/0010-tenancy-and-compliance.md))
- **Capacity was measured with fake providers only.** It says nothing about provider rate limits, provider latency, network or real telephony, so `MAX_CONCURRENT_CALLS` stays 20. ([ADR 0011](adr/0011-pilot-hardening.md))

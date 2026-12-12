# results/

Raw measurement output lives here. Every number published in [README.md](../README.md) and [BENCHMARKS.md](../BENCHMARKS.md) comes from a committed JSON file in this folder, along with the command that produced it.

## Committed files

- **Real-provider benchmarks (`m4-bench-real-{02,03,04,06,07,08}.json`) and simulator traces (`m4-sim-real-{02,03,04,06,07,08}.json`).** Each run replays caller audio through the local phone simulator across 20 scripted scenarios (never live phone calls) against real providers: Deepgram ASR, Anthropic Claude Haiku (`claude-haiku-5-5`), and Cartesia TTS (`real-02`, `real-03`) or Deepgram Aura TTS (`aura-2-thalia-en`, `real-04`, `real-06`, `real-07`, `real-08`).
  - **Recommended run:** `real-08` ([m4-bench-real-08.json](m4-bench-real-08.json), [m4-sim-real-08.json](m4-sim-real-08.json)), with calendar pinned to `2026-12-09` at `10:00` in the tenant time zone.
  - Earlier runs (`real-02`, `real-03`, `real-04`, `real-06`, `real-07`) remain committed for history; Cartesia runs and Deepgram Aura runs are separate baselines ([ADR 0007](../docs/adr/0007-deepgram-aura-tts.md)).
- **Gateway capacity load test ([m6-load-load-m6.json](m6-load-load-m6.json)).** Stepped concurrency test (`load-m6`) using deterministic fake ASR, LLM and TTS over the local phone media protocol on an Apple M2 (8 cores, 8 GB, Node v24.19.0). Measures the gateway alone, not external provider latency, rate limits, network, or real telephony.

Fake-mode benchmark outputs (`m4-sim-ci.json`, `m4-bench-ci.json`, `m6-load-ci.json`) are not committed; CI uploads them as workflow artifacts.

## Rules

- Never edit a results file by hand after it is committed. Re-run with a fresh run ID and commit the new file instead (`pnpm bench` and `pnpm load` refuse an existing run ID).
- Each file records the git commit, command, provider mode (`real` or `fake`), and raw per-scenario or per-step measurements alongside the summary.
- Run `pnpm bench:md` after committing a new real benchmark or load report to regenerate [BENCHMARKS.md](../BENCHMARKS.md) and the waterfall SVGs in [docs/bench](../docs/bench).

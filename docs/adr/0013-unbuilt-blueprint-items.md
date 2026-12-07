# ADR 0013: Unbuilt blueprint items

Status: Accepted, 2026-12-06.

## Context

M6 was the last roadmap milestone. The blueprint in section 2 of [AGENTS.md](../../AGENTS.md) names some items that were never built. This ADR records them, so the gap is a decision rather than an omission. [docs/architecture.md](../architecture.md) compares the full blueprint with what was built.

## Decision

These items are not built:

- **CRM write tool.** Booking data lives in Parley's own Postgres (`bookings`, `sms_messages`), and the dashboard reads it there. There was no CRM to write to within the zero-spend portfolio scope.
- **faster-whisper.** It was listed as a local ASR option. Deepgram in real mode and the deterministic fake ASR covered every need.
- **ElevenLabs and Piper.** They were listed as later TTS options. Deepgram Aura (the default since [ADR 0007](0007-deepgram-aura-tts.md)), Cartesia and the fake TTS covered every need.
- **Redis.** Only a host port (6380) was reserved. Nothing needed it: the login rate limit is stored in Postgres, and scheduled retention takes a Postgres advisory lock.
- **Playwright E2E.** No browser test harness was added. The blueprint's E2E requirement, tests that drive simulated calls in CI, is met by `parley-sim` replaying every scenario against a fake gateway ([ADR 0005](0005-simulator-and-benchmarks.md)).

## Consequences

Each item stays out of scope until a real pilot needs it. Adding one later follows the existing rules: a provider goes behind the interfaces in `apps/gateway/src/providers/types.ts` with a deterministic fake, and a tool goes in `apps/gateway/src/tools/toolbox.ts`, tenant-scoped and idempotent.

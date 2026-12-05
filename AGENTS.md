# AGENTS.md

This is the guide for coding agents (Claude Code, Codex, Cursor and others) working on Parley; CLAUDE.md imports it, so read the Standing rules section (9) before changing anything.

## 1. What Parley is

**Problem.** Small service businesses lose money on missed calls. Existing voice agents are hard to evaluate: nobody can say how fast they answer, how they handle interruptions, or whether a prompt change made calls worse.

**Product.** Parley is a real-time, multi-tenant AI voice receptionist for small service businesses (barbershop, HVAC, restaurant, apartment leasing). It answers calls with sub-second turn latency, handles interruptions (barge-in), books appointments, and ships with a call simulator that scores every change.

**Users.** 1 to 3 real pilot businesses and their callers. Pilots stay out of health data.

## 2. Target architecture (the blueprint)

This section is the target, not a description of today. Section 5 (Current state) says what exists. When code and this blueprint disagree, the code is the current state.

### Components

- **Caller:** phone (PSTN) or browser.
- **Telephony:** Twilio Media Streams first (8 kHz mu-law over WebSocket); LiveKit SIP as a later option. The browser demo sends mic audio over WebSocket.
- **Media gateway** (TypeScript, `apps/gateway`): one session per call, WebSocket transport, backpressure, and a per-call state machine: `listening`, `thinking`, `speaking`, `interrupted`, `ended`.
- **Voice pipeline** (inside the gateway):
  - VAD and end-of-turn detection.
  - Streaming ASR: Deepgram first; faster-whisper as a local option.
  - LLM through Parley's own small router: Anthropic first; streaming tokens, tool calls, cancellation with `AbortController`.
  - Streaming TTS: Cartesia first; ElevenLabs or Piper as options. TTS starts on the first complete sentence.
- **Provider interfaces:** ASR, LLM, TTS, SMS and calendar each sit behind a TypeScript interface with a deterministic fake implementation. Fakes are the default, so tests and CI cost $0.
- **Tools:** calendar booking, SMS confirmation, CRM write, warm transfer to a human, voicemail fallback.
- **Postgres** (`packages/db`, Drizzle ORM): tenants, calls, turns, bookings, audit log. Every tenant-owned row carries `tenant_id`. Row-level security arrives in M5.
- **Recordings:** S3-compatible storage with a per-tenant retention policy.
- **Dashboard** (Next.js, `apps/web`): onboarding, call list, transcript with audio, outcomes, bookings, later Stripe billing.
- **Simulator** (Python, `sim/`): LLM-driven synthetic callers with personas, accents and background noise, run against the gateway. Scenario pass rate is the eval.
- **Metrics:** OpenTelemetry spans per turn; a per-turn latency waterfall stored for every call.

### Data flow

| From      | To         | What                         |
| --------- | ---------- | ---------------------------- |
| Caller    | Telephony  | voice                        |
| Telephony | Gateway    | audio frames                 |
| Gateway   | Pipeline   | audio frames, control events |
| Pipeline  | Tools      | tool calls                   |
| Pipeline  | Postgres   | turns                        |
| Gateway   | Recordings | call audio                   |
| Postgres  | Dashboard  | calls, turns, bookings       |
| Simulator | Gateway    | test calls                   |
| Pipeline  | Metrics    | spans and timings            |

### Turn lifecycle

1. **Audio in:** frames stream to the gateway.
2. **Detect speech:** VAD and end-of-turn decide the caller finished; partial transcripts stream meanwhile.
3. **Think:** the LLM streams tokens; tool calls run while the agent keeps the caller informed.
4. **Speak:** TTS streams the first sentence as soon as it exists.
5. **Barge-in:** caller speech during playback stops playback, aborts the in-flight LLM request and cancels TTS; the turn is marked interrupted.
6. **Record:** every turn stores text and timestamps; audio goes to storage.
7. **Score:** the simulator replays scenarios; pass rate and p95 latency are charted.

## 3. Latency model (definitions every measurement uses)

Per-turn timestamps, all stored with millisecond precision:

- `t_speech_end`: the caller stopped speaking.
- `t_asr_final`: the final transcript for the turn arrived.
- `t_llm_first_token`: the first LLM token arrived.
- `t_tts_first_byte`: the first TTS audio byte arrived.
- `t_playback_start`: the first agent audio byte was sent to the caller.

Definitions:

- **Turn latency** = `t_playback_start - t_speech_end` (caller stops speaking to first agent audio byte sent).
- **Barge-in latency** = caller speech onset during playback to playback stopped.
- **Waterfall stages:** ASR finalization, LLM first token, TTS first byte, transport.

Goals (targets, not results): p50 under [800] ms and p95 under [1500] ms turn latency; barge-in under [200] ms. Brackets mean not measured yet.

The TypeScript type for these fields is `TurnTimings` in `packages/shared`. The `turns` table in `packages/db` stores the same five fields as nullable `timestamptz(3)` columns.

## 4. Quality bar

- Per-stage latency budgets are enforced in tests. Cancellation and backpressure are tested under packet loss and slow TTS.
- E2E tests drive simulated calls in CI. Tenant-isolation tests attempt cross-tenant reads and must fail.
- Webhooks are idempotent. Reconnects are handled. Deploys drain gracefully.
- Secrets live only in env vars. Data is encrypted at rest. There is an audit log and a documented retention policy.
- `BENCHMARKS.md` reports only numbers backed by committed raw JSON in `results/` plus the exact command that produced them.

## 5. Current state

Every PR updates this section. Last updated by M1, fix round 2 (barge-in needs confirmed words). Fix round 1 added the end-of-turn timer, kept answers while thinking, and added `end_reason`.

M0 (foundation) and M1 (browser voice loop) are done. The voice loop runs in the browser at `/talk`: mic to the gateway, streaming ASR, LLM, streaming TTS back, end-of-turn detection, barge-in that cancels work, a per-turn latency overlay, and the five timestamps stored per agent turn. With `PARLEY_PROVIDERS=fake` (the default) it runs fully offline at $0; `real` uses Deepgram, Anthropic and Cartesia.

What exists:

- **Monorepo:** pnpm workspaces (pnpm 10 pinned via `packageManager`, Node 22 or newer), TypeScript strict, Biome for lint and format, Vitest for tests. Python 3.12 with uv, ruff and pytest for `sim/`. MIT license.
- **`packages/shared`:** the only definition of the wire protocol, imported by gateway and browser.
  - `messages.ts`: a Zod discriminated union. Client to server: `ping`, `session.start` (declares `pcm_s16le`, 16000 Hz, mono; nothing else is accepted), `session.end`, `playback.started`. Server to client: `pong`, `session.ready` (callId), `state`, `transcript.partial`, `transcript.final`, `agent.text` (deltas), `playback.stop` (barge-in), `turn.timings` (the five timestamps, turn latency, waterfall stages, barge-in latency, `endReason`, `eotTrigger`, `bargeInSource`), `error`.
  - `EOT_TRIGGERS` (`speech_final`, `silence_timer`, `utterance_end`) `END_REASONS` (`completed`, `barge_in`, `superseded`, `provider_error`, `call_ended`) and `BARGE_IN_SOURCES` (`partial`, `final`, `end_of_turn`).
  - `audio.ts`: binary frames. Byte 0 is the kind (`0x01` = audio), the rest is PCM s16le; payload at most 250 ms (8000 bytes) and a whole number of samples. `encodeAudioFrame`, `decodeAudioFrame` (never throws), `pcmBytesToInt16`.
  - `timings.ts`: `TurnTimings`, `turnLatencyMs`, `waterfallStages`. Also provider name enums.
- **`packages/db`:** Drizzle schema for `tenants`, `calls`, `turns`, with two committed migrations.
  - `0001` adds a unique `(id, tenant_id)` on `calls` and a composite foreign key from `turns (call_id, tenant_id)`, so a turn cannot belong to another tenant's call (tested). It also adds `turns.t_barge_in_start` and `turns.t_playback_stop` (`timestamptz(3)`) and `calls.providers` (jsonb: mode, ASR, LLM, model, TTS).
  - `0002` adds `turns.end_reason` (enum, agent turns) and `turns.eot_trigger` (enum, on the caller turn and copied onto the agent turn that answers it), plus a CHECK that `interrupted` is true exactly when `end_reason = 'barge_in'`. Rows written before `0002` have both columns NULL.
  - `0003` adds `turns.barge_in_source` (enum `partial`, `final`, `end_of_turn`) and a CHECK that it is set exactly when `end_reason = 'barge_in'`. The CHECK is added `NOT VALID`, so `barge_in` rows from before `0003`, which have no source, stay. New rows are checked.
  - Idempotent seed for the demo tenant (`00000000-0000-4000-8000-000000000001`, "Demo Barbershop").
  - `@parley/db/testing` creates throwaway databases for tests.
  - No `bookings` or `audit_log` tables yet. No row-level security.
- **`apps/gateway`** (Fastify, `@fastify/websocket`, run from source with `tsx`):
  - HTTP: `GET /healthz`, `GET /readyz` (as in M0, bodies name `"service":"parley-gateway"`).
  - WebSocket `/v1/session` (`session.ts`): JSON validated with the shared schema; binary frames accepted only after `session.start`, only with kind `0x01`, only within the size limit; anything else gets an `error` and the socket stays open.
  - `call-session.ts`: one per call. It creates the `calls` row (channel `browser`, demo tenant, providers), runs ASR, detects end of turn, and streams the LLM with an `AbortController`. TTS starts on the first complete sentence (`sentences.ts`), and agent audio is sent in 40 ms frames. Barge-in happens only once agent audio has been sent (`speaking`), and only on confirmed caller words. `SpeechStarted` never stops playback: it records a candidate onset (used as `t_barge_in_start` if a barge-in follows). A partial, final or end of turn interrupts only with at least `BARGE_IN_MIN_WORDS` words whose first word starts at or after `t_playback_start` (first-word offset mapped to the gateway clock; without an offset the event must arrive 300 ms after playback start). Words at an end of turn that do not qualify are stored as a caller turn and answered once the agent turn ends. A barge-in sends `playback.stop`, aborts the LLM, calls TTS `cancel()`, drops queued audio, stores the turn with `end_reason = barge_in` (the only case with `interrupted = true`) and its `barge_in_source`, and returns to `listening`. It stays in `speaking` until the estimated end of client playback, so late barge-in still works. While still `thinking` (no audio sent), speech onset and partials are ignored. Only a new end of turn with words cancels the pending answer (`superseded`), and the gateway then answers once to the caller's combined words since the last agent reply. Other end reasons: `completed`, `provider_error` (LLM or TTS failed), `call_ended` (the call ended mid-turn). It stores a `turns` row per caller and agent turn and sends `turn.timings` after each agent turn.
  - `state-machine.ts`: pure; `listening`, `thinking`, `speaking`, `interrupted`, `ended` with an explicit transition table; illegal transitions throw.
  - `outbound.ts`: bounded queue (750 frames) that only writes while the socket's `bufferedAmount` is under 64 KB; overflow frames are dropped and counted.
  - `providers/end-of-turn.ts`: `EndOfTurnGate`, used by both ASRs. A final segment with text arms a silence timer (`END_OF_TURN_SILENCE_MS`); new words cancel it, and another final restarts it. `speech_final` ends the turn at once; `UtteranceEnd` is the last fallback. First trigger wins, once per utterance, and it is reported with the end-of-turn event.
  - `providers/`: interfaces (`types.ts`; ASR partials and finals carry the first word's audio offset); deterministic fakes (`fake.ts`: energy-VAD ASR on audio time with scripted transcripts and all three end-of-turn triggers (endpointing, optional speech_final, silence timer, UtteranceEnd), stageable from tests, scripted word-by-word LLM, tone TTS, all with controllable timing); real Deepgram live ASR (`deepgram.ts`, raw WebSocket), Anthropic streaming via the official SDK (`anthropic.ts`), Cartesia WebSocket TTS (`cartesia.ts`); `router.ts` picks them from config.
  - `prompt.ts`: short system prompt for the Demo Barbershop receptionist (short spoken sentences, no markdown, cannot book yet).
  - Config (Zod): `PARLEY_PROVIDERS=real` requires `ANTHROPIC_API_KEY`, `ANTHROPIC_MODEL`, `DEEPGRAM_API_KEY`, `CARTESIA_API_KEY`, `CARTESIA_VOICE_ID` and fails fast naming each missing one, never values. Optional: `ANTHROPIC_EFFORT`, `DEEPGRAM_MODEL` (default `nova-3`), `CARTESIA_MODEL` (default `sonic-3`). `END_OF_TURN_SILENCE_MS` (default 500, 0 disables, max 5000) and `BARGE_IN_MIN_WORDS` (default 2, 1 to 10) apply in both modes. Fake mode needs no keys.
  - Logging: Pino with the M0 redaction. Audio and transcript text are never logged at info level.
  - `pnpm measure:m1` (`src/cli/measure-m1.ts`): reads agent turns of browser calls from Postgres (real mode by default; `--mode fake|all`, `--since ISO_TIME`, `--out-dir DIR`). It writes `results/m1-browser-turns-YYYYMMDD-HHMM.json` (UTC) with raw per-turn timings plus `end_reason` and `eot_trigger`, nearest-rank p50/p95 turn latency overall and split by `eot_trigger`, counts by `end_reason`, by `eot_trigger` and by `barge_in_source` (barge-in turns only; `unknown` for rows from before the column), per-turn `barge_in_source`, barge-in latencies, providers and model, git commit, machine and the command. It writes nothing if there are no matching turns.
- **`apps/web`:** Next.js App Router, React, Tailwind, port 3100.
  - `/`: gateway status and a link to `/talk`.
  - `/talk`: start and stop buttons, mic capture through an AudioWorklet (`public/worklets/pcm-capture.js`, any device rate down to 16 kHz s16le, 20 ms frames), agent playback through Web Audio with an 80 ms jitter buffer that `playback.stop` flushes at once, live state, transcript and a per-turn latency overlay (turn latency, the four waterfall stages, barge-in latency, the turn's end reason with the barge-in source, and its end-of-turn trigger). Only barge-in marks a transcript line as interrupted.
- **`sim/`:** unchanged from M0 (`parley-sim --version`, `parley-sim health`).
- **`infra/docker-compose.yml`:** compose project `parley`; `postgres:17` on 127.0.0.1:5433.
- **CI:** Node job (frozen install, Biome, typecheck, migrate, seed, Vitest against a `postgres:17` service) and Python job (uv sync, ruff, pytest). Every action is pinned to a release commit SHA. `PARLEY_PROVIDERS=fake`, no secrets. The gateway's Vitest config also forces fake mode and strips provider keys, so tests can never call a paid API.
- **Tests (169):** all use fake providers.
  - shared, 45: every message type round-trips, invalid messages rejected, audio frame round trip and rejections, waterfall math.
  - db, 8: migrations on an empty database, seed idempotent, tenant-mismatch insert fails, `interrupted` must match `end_reason`, `barge_in_source` CHECK, and `0003` applied over existing `0002` rows.
  - gateway, 105:
    - state machine: every allowed transition, every illegal one rejected;
    - a normal turn with ordered timestamps and latency equal to `t_playback_start - t_speech_end`;
    - barge-in: `playback.stop` sent, LLM signal aborted, TTS cancelled, no audio after the stop, turn stored as `barge_in`, back to `listening`; also after an audio gap and during the playback tail;
    - end of turn: each trigger (`speech_final`, silence timer, `UtteranceEnd`) ends the turn exactly once, and new speech cancels the timer (gate and fake ASR);
    - speech while thinking: onset and partials do not abort the answer and audio still plays; a second end of turn gives exactly one answer from the combined caller text;
    - barge-in needs confirmed words:
      - `SpeechStarted` alone and a one-word partial do not interrupt;
      - a two-word partial does, with `t_barge_in_start` at the speech onset;
      - words that started before playback are answered afterwards;
      - sources `partial`, `final` and `end_of_turn`;
      - `BARGE_IN_MIN_WORDS=1`.
    - `end_reason` for `completed`, `barge_in`, `superseded`, `provider_error` and `call_ended`, with `interrupted` only for `barge_in`;
    - backpressure: stalled socket keeps the queue at its cap; slow TTS keeps it near empty;
    - WebSocket binary rules and a full turn over a real socket;
    - real-mode config errors;
    - Postgres turn store;
    - measurement stats and query, including counts by `end_reason` and `eot_trigger` and latency split by trigger;
    - plus the M0 tests.
  - web, 4: worklet resampling at 48, 44.1 and 16 kHz.
  - sim, 7.
- **Docs:** `docs/adr/0001-stack.md`, `docs/adr/0002-voice-loop.md` (audio format and framing, providers, end of turn and barge-in, how `t_playback_start` is measured), `results/README.md`.

How to talk to it:

- Fake mode (default, $0): `pnpm dev`, open `http://localhost:3100/talk`, press Start, allow the mic, speak, then pause. The fake ASR "hears" scripted lines whenever you speak, and the agent answers with a quiet tone and scripted text. Speak over it to see barge-in.
- Real mode (paid): set `PARLEY_PROVIDERS=real` and the five variables in `.env`, restart `pnpm dev`, and talk at `/talk`. Use headphones. Then `pnpm measure:m1` writes a results file from the stored turns.

Known limits:

- **No real-provider runs in this PR.** The real providers have not been run by an agent: no paid calls without a brief saying so. They follow the vendors' current docs and are type-checked, but their first live run is Vijay's real-mode verify step. No latency numbers exist yet; section 7 stays placeholders until `pnpm measure:m1` output from real sessions is committed.
- **What `t_playback_start` covers:** it is when the gateway sends the first agent frame (section 3 definition). It excludes network transit and the browser's 80 ms jitter buffer. The client's `playback.started` report is accepted but not stored.
- **Barge-in latency** starts at the onset the ASR reports. With Deepgram that excludes Deepgram's own detection delay.
- **Echo:** echo cancellation is requested from the browser. Without headphones the agent's own voice can trigger barge-in, more so in fake mode, where any loud sound counts as speech.
- **Barge-in speed:** barge-in waits for `BARGE_IN_MIN_WORDS` confirmed words. A real interruption therefore stops playback roughly 0.3 to 0.5 s later than an onset-based one; the measured barge-in latency still starts at the speech onset and includes this. Background talk with clear words can still interrupt.
- **Held answers:** words held while the agent was speaking are answered after it finishes. That answer's turn latency includes the wait, because its timestamps are the caller's real ones.
- **Short timer cuts:** `END_OF_TURN_SILENCE_MS=500` can end a turn while a slow speaker pauses mid-sentence. If that happens the caller's next words supersede the pending answer (before audio starts) or barge in (after), so nothing is lost, but the agent may start an answer it then drops.
- **Reconnects:** a dropped Deepgram or Cartesia socket is reported as a provider error. There is no reconnect yet (M6).
- **LLM or TTS failure:** stored as `end_reason = provider_error` with an `error` message to the client. There is no retry.
- **No auth:** every browser session is the demo tenant (M5).
- **Port 8787 conflict:** another local Docker stack on the owner's Mac also publishes 8787. Workaround: set `GATEWAY_PORT`, `NEXT_PUBLIC_GATEWAY_URL` and `PARLEY_GATEWAY_URL` in `.env` to a free port. Moving the default is Vijay's call.
- `calls.status` values (`in_progress`, `completed`, `failed`) may change in M2.
- The gateway has no production bundle (M3).
- pnpm is pinned to 10 (pnpm 12 does not run under corepack 0.35). TypeScript is pinned to 5.9 (Next.js and drizzle-kit need the compiler API TypeScript 7 removed).

## 6. Milestones

Each milestone is one PR. The next starts when the previous merges.

- **M0 Foundation:** AGENTS.md, monorepo scaffold, Postgres in Docker on non-default ports, gateway health and WebSocket ping, web status page, simulator package, CI. Done when CI is green and the Mac verify commands pass.
- **M1 Voice loop:** browser mic to gateway to streaming ASR to LLM to streaming TTS, with barge-in and an on-screen per-turn latency overlay; fake providers for tests; real providers behind env keys. Done when Vijay can talk to it in the browser and interrupt it.
- **M2 Tools and dashboard:** calendar booking and SMS confirmation tools (fake by default), calls and turns persisted, Next.js transcript dashboard. Done when a booked appointment from a voice call appears in the dashboard.
- **M3 Real phone line:** Twilio Media Streams, recording disclosure, deploy (Fly.io unless decided otherwise), one recorded real call, README and a 60-second demo video. Done when a real phone call reaches the deployed agent.
- **M4 Simulator and benchmarks:** 20 scenarios with personas and scripted interruptions, latency waterfall chart, `BENCHMARKS.md` with p50 and p95 from results JSON. Done when `BENCHMARKS.md` is generated from committed results.
- **M5 Multi-tenant and compliance:** auth, Postgres row-level security, isolation tests, PII redaction, audit log, retention and deletion, consent disclosure, Stripe.
- **M6 Pilot hardening:** warm transfer, voicemail, load test with synthetic callers, reconnect and failure handling, OpenTelemetry dashboards.

## 7. Results (placeholders until measured)

Every cell stays a bracketed placeholder until a committed results JSON in `results/` backs it.

| Metric                 | Value              | Source         |
| ---------------------- | ------------------ | -------------- |
| Turn latency p50 / p95 | [ms] / [ms]        | [results file] |
| Barge-in latency       | [ms]               | [results file] |
| Task success           | [% of scenarios]   | [results file] |
| Capacity               | [concurrent calls] | [results file] |
| Real usage             | [calls handled]    | [results file] |
| Cost per call-minute   | [$]                | [results file] |

## 8. Local ports

Parley must run alongside other Docker stacks on the same Mac.

Never bind these default host ports: 5432, 3000, 6379, 9090, 3200, 4317, 4318. The compose project name is `parley`.

| Service                   | Host port    |
| ------------------------- | ------------ |
| Postgres                  | 5433         |
| Gateway                   | 8787         |
| Web                       | 3100         |
| Redis (reserved)          | 6380         |
| OTel collector (reserved) | 14317, 14318 |
| Grafana (reserved)        | 3300         |
| Prometheus (reserved)     | 9091         |
| Tempo (reserved)          | 3201         |

## 9. Standing rules (non-negotiable)

- **Never merge, tag or release.** Only Vijay merges, on his explicit word. Open a PR and stop.
- **No secrets anywhere:** no keys or tokens in the repo, commits, logs, prompts, traces or PR text. Read them from env vars. `.env` is gitignored; `.env.example` is the committed template with empty values.
- **Never invent numbers.** Benchmarks, README and resume text use only measured results with raw JSON in `results/`. Otherwise leave bracketed placeholders.
- **zsh-safe commands:** never use angle brackets in commands; use ALL_CAPS placeholders like `PR_NUMBER`. One command per line.
- **Mac first:** Apple Silicon, Docker Desktop, zsh, no Homebrew. Do not require brew. Every PR body lists the exact Mac commands to verify it.
- **Low cost:** fake providers by default (`PARLEY_PROVIDERS=fake`). Real provider calls only when a brief says so, behind an explicit opt-in, never in CI. Any real-money step needs a written estimate and Vijay's OK first.
- **One PR per milestone;** keep CI green; update Current state (section 5) and README in every PR.
- **Clean room:** no code or ideas from the owner's other repositories.

## 10. Working in this repo

From the repo root:

```
pnpm install
pnpm db:up
pnpm db:migrate
pnpm db:seed
pnpm check
pnpm dev
```

- `pnpm check` runs Biome, the TypeScript typecheck and every Vitest suite. DB tests need Postgres from `pnpm db:up` and `DATABASE_URL` set; scripts load `.env` from the repo root.
- Python: `cd sim`, then `uv run ruff check .` and `uv run pytest`.
- Schema change: edit `packages/db/src/schema.ts`, then `pnpm --filter @parley/db db:generate` and commit the generated SQL in `packages/db/drizzle/`. Never hand-edit applied migrations.
- WebSocket messages: add the variant to the union in `packages/shared/src/messages.ts` first; the gateway rejects anything the schema does not accept. Binary frames use the format in `packages/shared/src/audio.ts`.
- Providers: add a new one behind the interfaces in `apps/gateway/src/providers/types.ts`, with a deterministic fake for tests, and select it in `router.ts`. Tests and CI never call paid APIs.
- Voice loop: open `http://localhost:3100/talk` with `pnpm dev` running. `pnpm measure:m1` turns stored real-mode browser turns into a results file.

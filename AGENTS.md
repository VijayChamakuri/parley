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

Every PR updates this section. Last updated by M0.

What exists:

- **Monorepo:** pnpm workspaces (pnpm 10 pinned via `packageManager`, Node 22 or newer), TypeScript strict, Biome for lint and format, Vitest for tests. Python 3.12 with uv, ruff and pytest for `sim/`. MIT license.
- **`packages/shared`:** Zod schemas for WebSocket messages (a discriminated union on `type`: `ping`, `pong`, `error`), the `TurnTimings` type and zod schema matching section 3, and provider name enums (`ASR_PROVIDERS`, `LLM_PROVIDERS`, `TTS_PROVIDERS`, `SMS_PROVIDERS`, `CALENDAR_PROVIDERS`, `PROVIDER_MODES`). No provider interfaces or implementations yet.
- **`packages/db`:** Drizzle schema for `tenants`, `calls`, `turns`, with one generated SQL migration in `packages/db/drizzle/`. A migrate script, and an idempotent seed that creates one demo tenant (fixed id `00000000-0000-4000-8000-000000000001`, name "Demo Barbershop"). No `bookings` or `audit_log` tables yet. No row-level security.
- **`apps/gateway`:** Fastify with `@fastify/websocket`, run from source with `tsx` (no bundle step yet). `GET /healthz` (200 while the process is up), `GET /readyz` (runs `SELECT 1` with a 2 s timeout; 200, or 503 when the database is unreachable). Both bodies include `"service":"parley-gateway"` so a client can tell Parley apart from another server on the same port. WebSocket `/v1/session` validates every message with the shared schema: `ping` gets `pong` with `serverTime`; invalid JSON, unknown or client-forbidden types and binary frames get an `error` message and the socket stays open; max payload 64 KB. Config parsed from env with Zod (`DATABASE_URL` required; `GATEWAY_HOST` default 127.0.0.1, `GATEWAY_PORT` default 8787, `LOG_LEVEL`); it fails fast naming the bad variable and never prints values. Pino logging that censors key-, token-, secret- and password-like fields and masks credentials in URLs, bearer tokens and long key-like strings; health probes are not request-logged. CORS allows `http://localhost:WEB_PORT`. Clear exit message when the port is taken. Graceful close on SIGINT and SIGTERM. No audio, no pipeline, no state machine yet.
- **`apps/web`:** Next.js App Router, React, Tailwind, on port 3100. The home page shows "Parley" and polls the gateway's `/healthz` and `/readyz` every 5 s from the browser using `NEXT_PUBLIC_GATEWAY_URL` (read from the repo-root `.env`). A check counts as ok only when the body says `"service":"parley-gateway"`. Next.js agent-file generation is turned off in `next.config.ts` so this AGENTS.md stays the only guide.
- **`sim/`:** uv project `parley-sim` with a CLI: `parley-sim --version` and `parley-sim health` (calls the gateway `/healthz`; URL from `PARLEY_GATEWAY_URL`, default `http://localhost:8787`; exits 1 unless the body is Parley's with status ok). Uses only the standard library at runtime. No scenarios or synthetic callers yet.
- **`infra/docker-compose.yml`:** compose project `parley`; `postgres:17` on host port 5433 bound to 127.0.0.1, named volume, healthcheck.
- **CI** (`.github/workflows/ci.yml`): a Node job (install with frozen lockfile, Biome, typecheck, `db:migrate`, `db:seed`, Vitest, with a `postgres:17` service on 5433 so migration and DB tests run) and a Python job (`uv sync --locked`, ruff check, ruff format check, pytest). No secrets used.
- **Tests (44):** shared, 17 (message round trips, rejections, timing schema); db, 4 (migrations apply to a fresh temporary database, re-run is a no-op, seed twice leaves one tenant); gateway, 16 (healthz, readyz 200 with the DB and 503 without, CORS, ws ping/pong, invalid JSON, unknown type, client-sent pong, binary frame, config missing or invalid, log redaction); sim, 7 (version, health ok, default URL, unreachable, bad status, wrong service, no command). DB tests create and drop their own database, so dev data is never touched.
- **Docs:** `docs/adr/0001-stack.md` (stack and port plan), `results/README.md` (the results rule).

What does not exist yet: any voice feature, provider interfaces and fakes, tools, recordings, metrics, auth, deployment, benchmarks. No results have been measured.

Known issues and open decisions:

- Port 8787 is also published by another local Docker stack on the owner's Mac. While that stack runs, Parley's gateway cannot bind 8787 and exits with a clear message, and `curl localhost:8787/healthz` answers from the other service (its body lacks `"service":"parley-gateway"`). Workaround: set `GATEWAY_PORT`, `NEXT_PUBLIC_GATEWAY_URL` and `PARLEY_GATEWAY_URL` in `.env` to a free port. Whether to move the default is Vijay's call.
- `calls.status` is a Postgres enum (`in_progress`, `completed`, `failed`); the brief did not fix the values, so M1 or M2 may change them.
- The gateway has no production bundle; deployment packaging is part of M3.
- pnpm 12 ships as a native binary that corepack 0.35 cannot launch, so the repo pins pnpm 10.
- TypeScript is pinned to 5.9 because Next.js and drizzle-kit rely on the JavaScript compiler API that TypeScript 7 removed.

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
- WebSocket messages: add the variant to the union in `packages/shared/src/messages.ts` first; the gateway rejects anything the schema does not accept.

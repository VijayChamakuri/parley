# Contributing to Parley

This guide is for anyone changing the code. Read the rules at the end before opening a pull request.

## What Parley is

Parley is a real-time, multi-tenant AI voice receptionist for small service businesses. It answers a caller from the browser or a Twilio Media Streams connection, books appointments through tools, stops talking when the caller interrupts, and stores every turn with its timings. A Python simulator replays scripted callers and scores each change. The system as built is in [docs/architecture.md](docs/architecture.md); decisions are in [docs/adr](docs/adr).

## Repo layout

| Path | What |
| --- | --- |
| `apps/gateway` | Fastify media gateway: call sessions, voice pipeline, tools, providers, measurement |
| `apps/web` | Next.js dashboard and the `/talk` browser demo |
| `packages/shared` | Wire protocol (Zod), audio frames, tool inputs, business config, time helpers |
| `packages/db` | Drizzle schema, SQL migrations, seed, tenant-scoped queries, row-level security |
| `packages/recordings` | Local and S3-compatible call recording storage |
| `sim` | Python call simulator (`parley-sim`) |
| `infra` | Docker Compose for Postgres and the optional observability stack |
| `results` | Raw benchmark and load JSON behind every published number |

## Checks and tests

Node.js 22 or newer with pnpm 10 (via corepack), Docker Desktop, and uv for Python. From the repo root:

```
pnpm install
pnpm db:up
pnpm db:migrate
pnpm db:seed
pnpm check
```

- `pnpm check` runs Biome, the TypeScript typecheck and every Vitest suite; `pnpm test` runs the tests only. DB tests need Postgres from `pnpm db:up`.
- Python: `cd sim`, then `uv run ruff check .` and `uv run pytest`.
- `pnpm bench --run-id RUN_ID` replays all scenarios against a fake-provider gateway and scores them, as CI does.
- Schema changes: edit `packages/db/src/schema.ts`, run `pnpm --filter @parley/db db:generate`, and commit the generated SQL. Never edit an applied migration.
- A new tenant-owned table needs `tenant_id`, an entry in `TENANT_TABLES` (`packages/db/src/tenant.ts`) and a forced RLS policy; the isolation tests fail otherwise. Runtime queries go through `withTenant` or `withTenantSql`.
- A new provider goes behind the interfaces in `apps/gateway/src/providers/types.ts` with a deterministic fake. A new tool goes in `apps/gateway/src/tools/toolbox.ts`, tenant-scoped, idempotent, returning failures as results.
- A new WebSocket message is added to the union in `packages/shared/src/messages.ts` first.

## Latency definitions

Each agent turn stores five millisecond timestamps: `t_speech_end`, `t_asr_final`, `t_llm_first_token`, `t_tts_first_byte` and `t_playback_start`.

- **Turn latency** (time to first audio) = `t_playback_start - t_speech_end`.
- **Time to answer** ends at the first audio of the actual answer, not a filler line.
- **Barge-in latency** = caller speech onset during playback to playback stopped.
- Goals: turn latency p50 under 800 ms and p95 under 1500 ms; barge-in under 200 ms. Measured results are in [BENCHMARKS.md](BENCHMARKS.md).

## Ports

Parley never binds 5432, 3000, 6379, 9090, 3200, 4317 or 4318, so it runs beside other local stacks. The compose project is `parley`.

| Service | Host port |
| --- | --- |
| Postgres | 5433 |
| Gateway | 8788 |
| Web | 3100 |
| Redis (reserved) | 6380 |
| OTel collector | 14317, 14318 |
| Grafana / Prometheus / Tempo | 3300 / 9091 / 3201 |
| Bench gateway / load gateway | 18788 / 18789 |

## Rules

- **Fake providers by default.** `PARLEY_PROVIDERS=fake` is the default; tests and CI never call a paid API or send a text.
- **Real provider runs are opt-in only** and never run in CI. Estimate the cost before any paid run.
- **Results only from committed JSON.** Every number in BENCHMARKS.md, the README or the docs comes from a file in `results/` and the command that produced it.
- **An ADR for any design change.** Add or amend a record in `docs/adr`.
- **No secrets** in the repo, commits, logs or traces; read them from env vars. `.env` is gitignored and `.env.example` holds empty values.
- **Commits have a human author** and no AI author or `Co-authored-by` trailers.
- Keep CI green, and update the README and docs in the same pull request as the change.

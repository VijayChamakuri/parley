# Parley

Parley is a real-time AI voice receptionist for small service businesses: barbershops, HVAC companies, restaurants, apartment leasing offices. It answers the phone, holds a natural conversation with sub-second turn latency, lets callers interrupt it (barge-in), books appointments and confirms them by SMS. It also ships with a call simulator that replays synthetic callers against every change and scores the result, so you can tell whether a prompt or provider change made calls better or worse, and how fast the agent really answers.

## Status

**Milestone M0: foundation.** No voice features yet. What exists today:

- a TypeScript gateway with `/healthz`, `/readyz` and a WebSocket ping/pong session,
- a Postgres schema for tenants, calls and turns, with migrations and a demo-tenant seed,
- a Next.js status page that shows whether the gateway and its database are up,
- a Python simulator CLI skeleton,
- CI for all of the above.

No latency or quality numbers have been measured yet. See [AGENTS.md](AGENTS.md) section 5 for the detailed current state and section 6 for the milestone plan.

## Prerequisites

Apple Silicon Mac with zsh. No Homebrew needed.

- [Docker Desktop](https://www.docker.com/products/docker-desktop/)
- Node.js 22 or newer, with corepack (ships with Node)
- [uv](https://docs.astral.sh/uv/) for the Python simulator
- [gh](https://cli.github.com/), the GitHub CLI

## Quickstart

From the repo root:

```
cp -n .env.example .env
corepack enable
pnpm install
pnpm db:up
pnpm db:migrate
pnpm db:seed
pnpm check
pnpm dev
```

Then, in a second terminal tab:

```
curl -s http://localhost:8787/healthz
curl -s http://localhost:8787/readyz
open http://localhost:3100
```

Both curls should print JSON containing `"service":"parley-gateway"`. Stop `pnpm dev` with Ctrl+C, then stop Postgres with `pnpm db:down`.

Simulator:

```
cd sim
uv run pytest
uv run parley-sim --version
uv run parley-sim health
```

If port 8787 is already taken by another program, the gateway exits with a message saying so. Set `GATEWAY_PORT`, `NEXT_PUBLIC_GATEWAY_URL` and `PARLEY_GATEWAY_URL` in `.env` to a free port and restart.

## Scripts

| Command | What it does |
| --- | --- |
| `pnpm dev` | Runs the gateway and the web app together |
| `pnpm check` | Biome lint and format check, typecheck, all TypeScript tests |
| `pnpm test` | All TypeScript tests (DB tests need `pnpm db:up`) |
| `pnpm build` | Production build of the web app |
| `pnpm format` | Format and fix with Biome |
| `pnpm db:up` / `pnpm db:down` | Start or stop Postgres in Docker |
| `pnpm db:migrate` | Apply SQL migrations |
| `pnpm db:seed` | Create the demo tenant (safe to repeat) |

## Ports

Parley avoids common default ports so it can run beside other local stacks. It never binds 5432, 3000, 6379, 9090, 3200, 4317 or 4318.

| Service | Host port |
| --- | --- |
| Postgres | 5433 |
| Gateway | 8787 |
| Web | 3100 |
| Redis (reserved) | 6380 |
| OTel collector (reserved) | 14317, 14318 |
| Grafana (reserved) | 3300 |
| Prometheus (reserved) | 9091 |
| Tempo (reserved) | 3201 |

## Repo layout

| Path | What |
| --- | --- |
| `apps/gateway` | Fastify media gateway (TypeScript) |
| `apps/web` | Next.js dashboard, currently a status page |
| `packages/shared` | Zod WebSocket message schemas, latency types, provider names |
| `packages/db` | Drizzle schema, SQL migrations, seed |
| `sim` | Python call simulator (`parley-sim`) |
| `infra` | Docker Compose for local Postgres |
| `results` | Raw benchmark JSON; every published number must have a file here |
| `docs/adr` | Architecture decision records |

## For coding agents

Read [AGENTS.md](AGENTS.md) first. It holds the architecture, the latency model, the milestone plan and the standing rules.

## License

MIT. See [LICENSE](LICENSE).

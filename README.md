# Parley

Parley is a real-time AI voice receptionist for small service businesses: barbershops, HVAC companies, restaurants, apartment leasing offices. It answers the phone, holds a natural conversation with sub-second turn latency, lets callers interrupt it (barge-in), books appointments and confirms them by SMS. It also ships with a call simulator that replays synthetic callers against every change and scores the result, so you can tell whether a prompt or provider change made calls better or worse, and how fast the agent really answers.

## Status

**Milestone M1: browser voice loop.** You can talk to the receptionist in the browser at `/talk`:

- Mic audio streams to the gateway.
- Streaming speech recognition detects when you finish a turn.
- The LLM streams a reply, and text-to-speech starts on its first sentence.
- Talking over the agent interrupts it.
- An on-screen overlay shows each turn's latency waterfall.

Every turn is stored in Postgres with its timestamps.

The default mode uses deterministic fake providers, so it runs offline and costs nothing. Real mode uses Deepgram, Anthropic and Cartesia.

No latency numbers have been published yet. They will come only from `pnpm measure:m1` output committed to `results/`. See [AGENTS.md](AGENTS.md) section 5 for the detailed current state and section 6 for the milestone plan.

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

If port 8787 is already taken by another program, the gateway exits with a message saying so. Set `GATEWAY_PORT`, `NEXT_PUBLIC_GATEWAY_URL` and `PARLEY_GATEWAY_URL` in `.env` to a free port and restart.

## Talk to it

Fake mode (the default, no keys, $0):

```
pnpm dev
open http://localhost:3100/talk
```

Press Start, allow the microphone, say something, then pause. The fake speech recognizer "hears" a scripted line whenever you speak. The fake agent answers with scripted text and a quiet tone. Speak while it is answering to interrupt it.

Real mode (calls paid APIs):

1. In `.env`, set `PARLEY_PROVIDERS=real` and fill in `ANTHROPIC_API_KEY`, `ANTHROPIC_MODEL`, `DEEPGRAM_API_KEY`, `CARTESIA_API_KEY` and `CARTESIA_VOICE_ID`. The gateway refuses to start in real mode if any of them is missing, and names the missing ones.
2. Restart `pnpm dev` and open `http://localhost:3100/talk`. Use headphones so the agent does not hear itself.
3. Talk, interrupt it a few times, then run:

```
pnpm measure:m1
```

That writes `results/m1-browser-turns-YYYYMMDD-HHMM.json` with the raw per-turn timings, p50 and p95 turn latency and barge-in latencies from your real-mode browser sessions.

Tuning: `END_OF_TURN_SILENCE_MS` (default 500) sets how long the gateway waits for more words after a final transcript segment before it answers. Lower answers sooner but may cut slow speakers off. `0` turns the timer off and leaves end of turn to Deepgram alone. `BARGE_IN_MIN_WORDS` (default 2) is how many of your words it takes to interrupt the agent while it speaks. A breath or click never interrupts it, and higher values mean fewer false interruptions but slower real ones.

## Simulator

```
cd sim
uv run pytest
uv run parley-sim --version
uv run parley-sim health
```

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
| `pnpm measure:m1` | Write a results JSON from stored real-mode browser turns |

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
| `apps/gateway` | Fastify media gateway: voice sessions, providers, measurement |
| `apps/web` | Next.js app: status page and the `/talk` voice demo |
| `packages/shared` | Wire protocol: Zod message schemas, binary audio frames, latency types |
| `packages/db` | Drizzle schema, SQL migrations, seed |
| `sim` | Python call simulator (`parley-sim`) |
| `infra` | Docker Compose for local Postgres |
| `results` | Raw benchmark JSON; every published number must have a file here |
| `docs/adr` | Architecture decision records |

## For coding agents

Read [AGENTS.md](AGENTS.md) first. It holds the architecture, the latency model, the milestone plan and the standing rules.

## License

MIT. See [LICENSE](LICENSE).

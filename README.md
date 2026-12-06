# Parley

Parley is a real-time AI voice receptionist for small service businesses: barbershops, HVAC companies, restaurants, apartment leasing offices. It answers the phone, holds a natural conversation with sub-second turn latency, lets callers interrupt it (barge-in), books appointments and confirms them by SMS. It also ships with a call simulator that replays synthetic callers against every change and scores the result, so you can tell whether a prompt or provider change made calls better or worse, and how fast the agent really answers.

## Status

**Milestone M2: tools and dashboard.** You can book an appointment by voice in the browser at `/talk`:

- The receptionist checks availability against the shop's hours and existing bookings.
- It books the slot and texts a confirmation, then reads the booking back.
- The dashboard at `/calls` and `/bookings` shows every call's transcript, outcome, bookings and texts.

The M1 voice loop underneath is unchanged:

- Streaming speech recognition with end-of-turn detection.
- LLM replies spoken as they stream.
- Interruptions that need real words.
- A per-turn latency overlay.

By default everything uses deterministic fakes, so it runs offline and costs nothing:

- **Voice:** fake mode plays a scripted booking call, but the tools, bookings and dashboard are real.
- **Texts:** they are recorded, never sent.

Real mode uses Deepgram, Anthropic and Cartesia. Real texts (Twilio) are off until the owner approves them.

No latency or success numbers have been published. They will come only from results files committed to `results/`. See [AGENTS.md](AGENTS.md) section 5 for the detailed current state and section 6 for the milestone plan.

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

## Talk to it and book an appointment

Fake mode (the default, no keys, $0):

```
pnpm dev
open http://localhost:3100/talk
```

Press Start, allow the microphone, and say three things, pausing after each; the words themselves don't matter. The fake speech recognizer "hears" a caller who:

1. asks for a haircut on Saturday at 10,
2. gives the name Sam Lee and the number 317 555 0100,
3. says goodbye.

The fake agent runs the real tools: it checks availability, books the slot, records a confirmation text and reads the booking back. Speak while it is answering to interrupt it. Then see the result:

```
open http://localhost:3100/calls
open http://localhost:3100/bookings
```

Run the same call again and the agent says 10 AM is taken. The database refuses overlapping bookings.

Real mode (calls paid APIs):

1. In `.env`, set `PARLEY_PROVIDERS=real` and fill in `ANTHROPIC_API_KEY`, `ANTHROPIC_MODEL`, `DEEPGRAM_API_KEY`, `CARTESIA_API_KEY` and `CARTESIA_VOICE_ID`. The gateway refuses to start in real mode if any of them is missing, and names the missing ones.
2. Restart `pnpm dev` and open `http://localhost:3100/talk`. Use headphones so the agent does not hear itself.
3. Ask for an appointment in your own words: a service, a day and time, your name and a mobile number. Interrupt it a few times, then run:

```
pnpm measure:m1
```

That writes `results/m1-browser-turns-YYYYMMDD-HHMM.json` with the raw per-turn timings, p50 and p95 turn latency and barge-in latencies from your real-mode browser sessions.

Tuning: `END_OF_TURN_SILENCE_MS` (default 500) sets how long the gateway waits for more words after a final transcript segment before it answers. Lower answers sooner but may cut slow speakers off. `0` turns the timer off and leaves end of turn to Deepgram alone. `BARGE_IN_MIN_WORDS` (default 2) is how many of your words it takes to interrupt the agent while it speaks. `BARGE_IN_ONSET_WINDOW_MS` (default 1500) limits how far before those words a detected speech onset still counts as the start of the interruption. `TOOL_FILLER_MS` (default 700) is how long a tool may run in silence before the agent says "One moment, let me check that." A breath or click never interrupts it, and higher values mean fewer false interruptions but slower real ones.

Text messages stay fake (`PARLEY_SMS=fake`): they are stored and shown on the call page as "not actually sent". `PARLEY_SMS=twilio` sends real, paid texts and needs `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN` and `TWILIO_PHONE_NUMBER`. Don't turn it on without the owner's written OK.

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
| `pnpm measure:m1` | Write a results JSON from stored real-mode browser turns (with tool time) |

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
| `apps/gateway` | Fastify media gateway: voice sessions, tools, providers, measurement |
| `apps/web` | Next.js app: `/talk` voice demo and the `/calls` and `/bookings` dashboard |
| `packages/shared` | Wire protocol, tool input schemas, business config, time-zone helpers |
| `packages/db` | Drizzle schema, SQL migrations, seed, dashboard queries |
| `sim` | Python call simulator (`parley-sim`) |
| `infra` | Docker Compose for local Postgres |
| `results` | Raw benchmark JSON; every published number must have a file here |
| `docs/adr` | Architecture decision records |

## For coding agents

Read [AGENTS.md](AGENTS.md) first. It holds the architecture, the latency model, the milestone plan and the standing rules.

## License

MIT. See [LICENSE](LICENSE).

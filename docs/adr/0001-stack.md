# ADR 0001: Stack and port plan

Status: accepted (M0)

## Context

Parley needs a low-latency media gateway that streams audio, talks to several streaming providers at once and cancels work quickly on barge-in. It also needs a dashboard, a database and an evaluation harness that can drive many synthetic calls. One person builds it, mostly with coding agents, on an Apple Silicon Mac that already runs other Docker stacks.

## Decisions

**TypeScript for the gateway, web and shared code.** The gateway is I/O-bound: WebSockets in, streaming HTTP and WebSockets out. Node's event loop fits that work, every provider we plan to use (Anthropic, Deepgram, Cartesia, Twilio) ships a TypeScript SDK, and `AbortController` gives one cancellation primitive across fetch, streams and our own code. Sharing Zod schemas between gateway and dashboard removes a class of wire-format bugs.

**Python for the simulator.** The simulator generates speech, mixes noise and accents and analyses audio. The Python audio and ML ecosystem is far ahead for that, and the simulator only talks to the gateway over the network, so the language boundary costs nothing. Keeping it separate also stops test code from leaking into the gateway.

**Fastify** over Express or a bare `ws` server: schema-friendly, fast, first-class plugins for WebSockets (`@fastify/websocket`) and CORS, `inject` and `injectWS` for tests without opening ports, and structured Pino logging built in.

**Drizzle ORM** over Prisma: schema in plain TypeScript, SQL-shaped queries, generated SQL migrations we commit and can read, no separate engine binary, works with `postgres.js`. Row-level security (M5) needs raw SQL control, which Drizzle does not hide.

**Postgres** as the one database: relational data (tenants, calls, turns, bookings), row-level security for tenant isolation, and timestamps with millisecond precision for the latency model.

**pnpm workspaces**: fast, strict about undeclared dependencies, simple monorepo without an extra build orchestrator. The version is pinned through `packageManager` and installed by corepack. pnpm 10 is pinned because pnpm 12 ships as a native binary that the current corepack cannot launch.

**Biome** over ESLint plus Prettier: one fast tool, one config, lint and format together.

**Vitest** for TS tests, **uv, ruff and pytest** for Python: fast, standard, no global installs beyond uv.

**TypeScript 5.9**, not 7: Next.js and drizzle-kit use the JavaScript compiler API that TypeScript 7 does not ship.

**Workspace packages export TypeScript source.** The gateway runs through `tsx` and Next.js compiles the web app, so M0 has no package build step. Bundling the gateway for deployment is decided in M3.

## Port plan

Parley must run alongside other local Docker stacks, so it never binds the common defaults 5432, 3000, 6379, 9090, 3200, 4317 or 4318. The compose project is named `parley`.

| Service                   | Host port    |
| ------------------------- | ------------ |
| Postgres                  | 5433         |
| Gateway                   | 8788         |
| Web                       | 3100         |
| Redis (reserved)          | 6380         |
| OTel collector (reserved) | 14317, 14318 |
| Grafana (reserved)        | 3300         |
| Prometheus (reserved)     | 9091         |
| Tempo (reserved)          | 3201         |

Postgres binds only to 127.0.0.1. The gateway binds to 127.0.0.1 by default (`GATEWAY_HOST`).

## Consequences

- Two language toolchains (Node and Python) in CI and on the Mac; both are installed without Homebrew (corepack and uv).
- Provider SDK choices stay in TypeScript; anything the simulator needs is reached over the gateway's network API.
- Gateway port: the default moved from 8787 to 8788 during M2, because another Docker stack on the owner's Mac already publishes 8787. `GATEWAY_PORT` still overrides it (with `NEXT_PUBLIC_GATEWAY_URL` and `PARLEY_GATEWAY_URL` pointing at the same port).

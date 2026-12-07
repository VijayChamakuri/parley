# Architecture

This is the system as built on `main`. The blueprint it is compared with is section 2 of [AGENTS.md](../AGENTS.md). Dashed nodes are not built. Labels marked "(simulated)" run only locally. Labels marked "(addition)" are not in the blueprint.

```mermaid
flowchart TB
  subgraph callers["Callers"]
    browser["Browser /talk, mic audio over WebSocket"]
    phonesim["pnpm phone:sim, one synthetic caller (simulated)"]
    simulator["Simulator parley-sim, 20 scripted scenarios (simulated)"]
    pstn["Real PSTN caller (not built)"]
  end

  subgraph transport["Telephony transport"]
    talkws["/v1/session WebSocket, PCM 16 kHz"]
    twiliows["/twilio/voice and /twilio/media, 8 kHz mu-law Media Streams (simulated, no real call)"]
  end

  livekit["LiveKit SIP (not built)"]

  subgraph gateway["Gateway, apps/gateway, Fastify"]
    states["Per-call state machine: listening, thinking, speaking, interrupted, ended"]
    subgraph pipeline["Voice pipeline"]
      asr["ASR: Deepgram nova-3, or fake"]
      eot["End-of-turn gate"]
      router["Provider router"]
      llm["LLM: Anthropic, or fake"]
      spec["Speculative LLM request and early tool start (addition)"]
      tmpl["Templated answers (addition)"]
      tts["TTS: Deepgram Aura default, Cartesia option, or fake"]
    end
    subgraph tools["Tools"]
      avail["check_availability"]
      book["book_appointment"]
      sms["send_sms_confirmation, SMS: fake default, Twilio option"]
      transfer["transfer_to_human, telephony control: fake default, Twilio option"]
      voicemail["leave_voicemail"]
      crm["CRM write (not built)"]
    end
  end

  whisper["faster-whisper (not built)"]
  eleven["ElevenLabs (not built)"]
  piper["Piper (not built)"]

  pg[("Postgres 17: tenants, calls, turns, bookings, audit_log, forced row-level security")]
  rec[("Recordings: local files by default, S3-compatible opt-in")]
  web["Dashboard, apps/web, Next.js"]
  shared["packages/shared contracts: messages, audio frames, tools, timings"]
  otel["OpenTelemetry spans and metrics, OTEL_ENABLED"]
  obs["observability compose profile: collector, Tempo, Prometheus, Grafana"]
  redis["Redis (not built, port reserved)"]
  fly["Fly.io deploy (not built)"]

  browser --> talkws
  phonesim --> twiliows
  simulator --> twiliows
  pstn -.-> twiliows
  livekit -.-> transport
  talkws --> states
  twiliows --> states
  states --> asr
  asr --> eot
  eot --> llm
  spec -.-> llm
  llm --> tools
  tools --> tmpl
  llm --> tts
  tmpl --> tts
  tts --> states
  router -.-> asr
  router -.-> llm
  router -.-> tts
  whisper -.-> asr
  eleven -.-> tts
  piper -.-> tts
  tools --> pg
  states --> pg
  states --> rec
  pg --> web
  rec --> web
  shared -.-> gateway
  shared -.-> web
  gateway --> otel
  otel --> obs
  redis -.-> gateway
  fly -.-> gateway

  classDef notbuilt stroke-dasharray: 5 5
  classDef simulated stroke-dasharray: 2 2
  class pstn,livekit,crm,whisper,eleven,piper,redis,fly notbuilt
  class phonesim,simulator,twiliows simulated
```

## Blueprint vs built

| Component | Blueprint | Built | Why | ADR |
| --- | --- | --- | --- | --- |
| Telephony | Twilio Media Streams from the phone network | The same Media Streams protocol at `/twilio/voice` and `/twilio/media`, driven only by `pnpm phone:sim` and `parley-sim` over a local connection. No real call was made. | The Twilio trial account blocks Stream and has no owned number, and a paid upgrade was declined. A real call needs a paid Twilio account. | [0004](adr/0004-phone-line-local.md) |
| LiveKit SIP | Named as a later telephony option | Not built | The Twilio Media Streams protocol covered the simulated phone path. | [0013](adr/0013-unbuilt-blueprint-items.md) |
| Deploy | Fly.io | None. Everything runs on the Mac. | Fly.io deployment was out of scope; there was no deploy. | [0004](adr/0004-phone-line-local.md), [0011](adr/0011-pilot-hardening.md) |
| TTS default | Cartesia first in the original blueprint; AGENTS section 2 now says Aura since ADR 0007 | Deepgram Aura by default (`TTS_PROVIDER=deepgram`, `aura-2-thalia-en`), Cartesia with `TTS_PROVIDER=cartesia` | Cartesia's free credits ran out, and the existing Deepgram credits cover Aura. | [0007](adr/0007-deepgram-aura-tts.md) |
| Simulator callers | LLM-driven synthetic callers with personas, accents and background noise | 20 scripted JSON scenarios with committed caller clips, plus white, pink or babble noise mixed at runtime | Replays use the same clips across provider modes and make no caller-synthesis requests, so runs are comparable and cost nothing. | [0005](adr/0005-simulator-and-benchmarks.md) |
| Recordings storage | S3-compatible storage with per-tenant retention | `@parley/recordings`: local files under `data/recordings` by default (`PARLEY_RECORDINGS=local`), S3-compatible storage with `PARLEY_RECORDINGS=s3`. Retention deletes both rows and files. | Local files keep the default at zero cost; the S3 path is opt-in. | [0004](adr/0004-phone-line-local.md), [0010](adr/0010-tenancy-and-compliance.md) |
| Dashboard onboarding | Onboarding is listed in the dashboard | Not built. There is no sign-up or onboarding page; owners and staff are created with `pnpm user:create --tenant TENANT_ID --email EMAIL --role owner\|staff` (password on stdin), and there is no tenant-creation command: `pnpm db:seed` creates only the demo tenant. | A self-serve flow was outside the zero-spend portfolio scope; AGENTS.md lists "no sign-up, invitations or password reset" as a known limit. | [0013](adr/0013-unbuilt-blueprint-items.md) |
| Stripe billing | Listed as later in the dashboard | Test mode only. `/billing` shows the plan, a checkout link and monthly call minutes; the fake billing provider is the default, Stripe accepts only `sk_test_` keys and refuses live keys, and usage is not reported to Stripe. Live billing is not built. | Zero-spend portfolio scope with no paying tenants. | [0010](adr/0010-tenancy-and-compliance.md), [0013](adr/0013-unbuilt-blueprint-items.md) |
| CRM write tool | One of the tools | Not built | Booking data lives in Parley's own Postgres, and there was no CRM to write to within the zero-spend scope. | [0013](adr/0013-unbuilt-blueprint-items.md) |
| faster-whisper, ElevenLabs, Piper | Listed as options: faster-whisper as a local ASR, ElevenLabs or Piper as later TTS | Not built. ASR is Deepgram or fake; TTS is Aura, Cartesia or fake. | The options were never needed. | [0013](adr/0013-unbuilt-blueprint-items.md) |
| Redis | Listed as later in the original stack; today only a reserved port (6380) | Not built | Nothing needed it: the login rate limit is stored in Postgres, and scheduled retention takes a Postgres advisory lock. | [0013](adr/0013-unbuilt-blueprint-items.md) |
| Playwright E2E | Listed as later in the original stack; section 4 asks for E2E tests that drive simulated calls in CI | No browser test harness. CI runs all scenarios through `parley-sim` against a fake gateway and scores them. | The simulated-call E2E requirement is met without a browser harness. | [0005](adr/0005-simulator-and-benchmarks.md), [0013](adr/0013-unbuilt-blueprint-items.md) |
| Templated answers | Not in the blueprint | An unambiguous `check_availability` result, a closed day, or a successful booking text is spoken from a template, skipping the next model round (`TEMPLATED_AVAILABILITY`, default true) | The second model round was the largest remaining cost on availability turns. | [0008](adr/0008-latency-round-2.md) |
| Speculative LLM and early tool start | Not in the blueprint | A model request can start at a complete-sounding final and stays buffered until the end of turn adopts it; a data tool starts when its tool block is complete | Overlap the model and tools with the end of the caller's turn. | [0012](adr/0012-latency-round-3.md) |

## Where each piece lives

- **Transport:** `apps/gateway/src/app.ts` (`/v1/session`, Twilio routes), `apps/gateway/src/session.ts`, `apps/gateway/src/telephony/twilio-voice.ts`, `apps/gateway/src/telephony/twilio-media.ts`, `packages/shared/src/twilio.ts`.
- **Call state:** `apps/gateway/src/state-machine.ts`, `apps/gateway/src/call-session.ts`.
- **Pipeline:** `apps/gateway/src/providers/` (`deepgram.ts`, `end-of-turn.ts`, `anthropic.ts`, `deepgram-tts.ts`, `cartesia.ts`, `fake.ts`, `router.ts`, `sms/`), `apps/gateway/src/tools/templated-answers.ts`.
- **Tools:** `apps/gateway/src/tools/toolbox.ts`, inputs in `packages/shared/src/tools.ts`; transfer through `apps/gateway/src/telephony/control.ts`.
- **Data:** `packages/db/src/schema.ts`, `packages/db/src/tenant.ts`, migrations in `packages/db/drizzle/`.
- **Recordings:** `packages/recordings/src/` (`local.ts`, `s3.ts`, `store.ts`).
- **Dashboard:** `apps/web`.
- **Simulator:** `sim/src/parley_sim/`, scenarios in `sim/scenarios/`; `pnpm phone:sim` is `apps/gateway/src/cli/phone-sim.ts`.
- **Telemetry:** `apps/gateway/src/telemetry/otel.ts`, `infra/docker-compose.yml` (`observability` profile), `infra/observability/`.

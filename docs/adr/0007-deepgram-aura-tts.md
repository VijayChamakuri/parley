# ADR 0007 — Deepgram Aura as the default voice

Accepted as a roadmap deviation approved by Vijay.

## Why

The month's Cartesia free credits are used up, so real-mode calls cannot synthesize speech with Cartesia until they renew. Parley already uses Deepgram for speech recognition, and the owner's existing Deepgram free credits cover Aura text-to-speech. Switching the agent's voice to Aura keeps real mode working at zero spend:

- no paid plan;
- no new provider account;
- no model upgrade that costs money.

## What changed

- **New provider.** `apps/gateway/src/providers/deepgram-tts.ts` (`DeepgramTts`, recorded as `deepgram-aura`) streams Deepgram's text-to-speech over its WebSocket API, `wss://api.deepgram.com/v1/speak`. It authenticates with the existing `DEEPGRAM_API_KEY`. Phone calls use `mulaw` at 8000 Hz and browser calls `linear16` at 16000 Hz.
- **Protocol** (from Deepgram's docs):
  - the client sends `Speak`, `Flush`, `Clear` and `Close`;
  - the server sends binary audio plus `Metadata`, `Flushed`, `Cleared` and `Warning`;
  - each sentence is one `Speak`, and `finish()` sends one `Flush`; the turn ends on the matching `Flushed`.
- **One turn at a time.** Audio frames carry no turn id, so the socket serves one turn at a time:
  - the turn that sends first owns it, and another turn's messages wait until the owner ends;
  - `cancel()` sends `Clear`, audio is dropped until `Cleared`, and no later turn's text is sent before then, so a cancelled turn's late audio cannot play into the next turn;
  - `Flushed` and `Cleared` are matched in send order, so a `Flushed` for a cancelled turn never ends a later one.
- **Undocumented behavior.** The docs do not say whether audio from text sent before a `Clear` can arrive before `Cleared`, so the provider assumes it can. A `Warning` about the Flush rate (Deepgram allows 20 Flushes a minute) is treated like a cancel for the waiting turn, which then fails rather than waiting forever.
- **Connection behavior** matches Cartesia after PR 9:
  - `warmUp()` opens the socket at call start, now with the call's audio format;
  - a send with no open socket reconnects and queues until open;
  - events from a replaced socket are ignored;
  - a lost socket fails only the turns in flight on it;
  - `close()` at call end never reconnects.
- **Socket closing between events.** Both providers now handle a send that finds the old socket closing before its close event arrived: they fail that socket's in-flight turns first, so no turn is left neither finished nor failed.
- **Config:**
  - `TTS_PROVIDER` is `deepgram` (default) or `cartesia`;
  - `DEEPGRAM_TTS_MODEL` defaults to `aura-2-thalia-en`, the Aura 2 English voice used in Deepgram's docs;
  - `CARTESIA_API_KEY` and `CARTESIA_VOICE_ID` are required only when `TTS_PROVIDER=cartesia` in real mode.
- **Recording and reporting:**
  - each call records the TTS name and model in `calls.providers` (`tts: "deepgram-aura"`, `ttsModel: "aura-2-thalia-en"`);
  - `pnpm bench:report` writes the distinct providers of a run into the report;
  - `pnpm bench:md` prints each run's TTS. Earlier reports did not record providers. Cartesia was the only real TTS before this ADR, so those runs are labelled Cartesia.
- **Tests and CI** stay on fakes. The new provider is tested against a fake socket, with no network.

## A new baseline

Runs that use Aura start a new baseline. The TTS synthesis stage, and therefore turn latency, is not comparable with real-02 or real-03, which used Cartesia. `BENCHMARKS.md` names each run's TTS so the runs are not compared silently. Any statement about Aura's latency or quality needs a committed real run with Aura.

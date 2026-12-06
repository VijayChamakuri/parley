# ADR 0002: Browser voice loop

Status: accepted (M1)

## Context

M1 is the first working voice loop: browser mic to gateway, streaming ASR, LLM, streaming TTS back to the browser, with barge-in and a per-turn latency overlay. Every decision here needs to hold up when the phone line (Twilio Media Streams, M3) and the simulator (M4) arrive, and everything must be testable for $0 with fake providers.

## Audio format and framing

- **Format:** PCM signed 16-bit little-endian, 16 kHz, mono, in both directions. 16 kHz is the native rate of the speech models we use, keeps a frame small (640 bytes per 20 ms), and resamples cleanly to and from 8 kHz mu-law for telephony later. The client declares it in `session.start`; the schema accepts nothing else, so a mismatched client fails loudly instead of producing noise.
- **Framing:** binary WebSocket messages. Byte 0 is the frame kind (`0x01` = audio); the rest is PCM. One byte of header leaves room for later kinds (for example marks or DTMF) without a second channel, and JSON control messages stay human-readable on the same socket.
- **Limits:** a payload must be a whole number of samples and at most 250 ms (8000 bytes). The browser sends 20 ms frames; the gateway sends 40 ms frames. Binary frames before `session.start`, unknown kinds, odd lengths and oversize frames get an `error` message and the socket stays open.
- **One definition:** the Zod message union and the frame helpers live in `packages/shared` and are imported by both the gateway and the browser.
- **Browser capture:** an AudioWorklet (`apps/web/public/worklets/pcm-capture.js`) downsamples the mic from the device rate with a box filter (the average over each output sample's input window). This is adequate for speech recognition and has a unit test with 48, 44.1 and 16 kHz input. `getUserMedia` asks for echo cancellation, noise suppression and auto gain.
- **Browser playback:** Web Audio buffers scheduled back to back with an 80 ms jitter buffer at the start of each burst. `playback.stop` stops every scheduled source at once.

## Providers

Each stage sits behind an interface in `apps/gateway/src/providers/types.ts` with a deterministic fake. `PARLEY_PROVIDERS=fake` is the default and the only mode tests and CI use. The gateway's Vitest config also forces it and removes provider keys, so a developer's `.env` can never make a test spend money.

- **ASR: Deepgram live streaming** (`v1/listen`, raw WebSocket, `linear16` at 16 kHz, `interim_results`, `endpointing=300`, `utterance_end_ms=1000`, `vad_events`). It streams partials quickly and reports speech onset and end-of-speech as events, which is exactly what turn-taking needs. The model comes from `DEEPGRAM_MODEL` (default `nova-3`).
- **LLM: Anthropic Messages API** through the official TypeScript SDK, streamed, with only text deltas forwarded. The model comes from `ANTHROPIC_MODEL`; there is no default because model choice trades cost against latency and belongs to the operator. The optional `ANTHROPIC_EFFORT` sets `output_config.effort`; lower effort answers faster. SDK retries are off: a voice turn cannot wait for backoff, and a retry after barge-in would waste money. The server-side refusal fallback is not enabled, because the model is chosen at runtime and the fallback's beta only applies to some models.
- **TTS: Cartesia** over its WebSocket API (`model_id` from `CARTESIA_MODEL`, default `sonic-3`; voice from `CARTESIA_VOICE_ID`; raw `pcm_s16le` at 16 kHz). There is one socket per call and one context per agent turn. Each sentence is sent as a continuation, so synthesis starts on the first sentence while the LLM is still writing. `cancel()` sends `{context_id, cancel: true}`.
- **Router:** `apps/gateway/src/providers/router.ts` picks implementations from config. It is deliberately small; a second LLM vendor becomes another branch.

The real providers were written against the vendors' published protocol docs. They are type-checked but not covered by automated tests, because tests never call paid APIs.

## End of turn and barge-in

- **End of turn** comes from the ASR: Deepgram's `speech_final` (endpointing), with `UtteranceEnd` as the fallback. The fake ASR uses an energy threshold and 500 ms of silence, measured in audio time so the same audio always gives the same events.
- **Barge-in** happens when the caller starts speaking (Deepgram `SpeechStarted`, or a non-empty partial transcript as a fallback) while the agent is thinking or speaking. The gateway:
  1. sends `playback.stop`,
  2. aborts the LLM request's `AbortController`,
  3. calls TTS `cancel()`,
  4. empties the outbound audio queue,
  5. stores the agent turn with `interrupted = true`,
  6. returns to `listening`.

  If no agent audio has been sent yet (`thinking`), steps 1 and the barge-in timestamps are skipped.
- **Playback window:** the gateway can send audio faster than real time, so it estimates when the client finishes playing: first frame sent, plus audio duration sent, plus a 250 ms tail. It stays in `speaking`, still interruptible, until then.
- **States:** `listening`, `thinking`, `speaking`, `interrupted`, `ended`. The allowed transitions are a table in `apps/gateway/src/state-machine.ts`; any other transition throws.

## Revision 1: end-of-turn timer and end_reason

The first real-mode browser call showed three problems:

1. **Slow end of turn, sometimes.** On some turns Deepgram's `speech_final` never came, so the turn waited for `UtteranceEnd` (`utterance_end_ms=1000`), and the ASR stage took far longer on those turns.
2. **Lost answers.** A stray `SpeechStarted` or partial while the agent was still thinking cancelled the answer, and the caller heard silence.
3. **Every agent turn was stored as `interrupted`.** Real barge-ins could not be told apart from cancelled or hung-up turns.

Changes:

- **End-of-turn timer.** `EndOfTurnGate` (`apps/gateway/src/providers/end-of-turn.ts`) owns end of turn for the Deepgram provider and the fake ASR. A final segment with text arms a timer of `END_OF_TURN_SILENCE_MS` (default 500 ms; 0 disables it). New words (a non-empty partial) cancel it, and another final restarts it. Three triggers: `speech_final` ends the turn at once, the timer ends it when it expires, and `UtteranceEnd` remains the last fallback. The first one wins, exactly once per utterance. The trigger travels with the end-of-turn event and is stored as `eot_trigger`. Deepgram's gate runs on wall-clock timers; the fake's runs on audio time, so tests stay deterministic.
- **Speech while thinking.** Before any agent audio has been sent, `SpeechStarted` and partials do not cancel the answer. Only a new end of turn with words does. The gateway then drops the pending answer (`superseded`) and answers once to the caller's combined words since the last agent reply. The superseded turn's user message in the LLM history is replaced by the combined one, so the model sees one user turn. Barge-in while speaking is unchanged, as is its latency measurement.
- **`end_reason`** on every agent turn:
  - `completed`;
  - `barge_in`, the caller spoke over agent audio;
  - `superseded`;
  - `provider_error`, the LLM or TTS failed;
  - `call_ended`, the call ended mid-turn.

  `interrupted` stays, and is true only for `barge_in`. A CHECK constraint enforces that (rows from before the column, with `end_reason` NULL, are exempt). `turn.timings` carries `endReason` and `eotTrigger`, and `pnpm measure:m1` reports counts by both and turn latency split by `eot_trigger`.

## Revision 2: barge-in needs confirmed words

This round is an approved deviation from the one-fix-round rule.

**Problem.** In a real browser call with headphones, nearly every agent turn ended as `barge_in` while the caller was silent: the agent stopped mid-sentence on its own. Some measured barge-in latencies were only a millisecond, which points to stale or non-speech ASR events, not real interruptions. While the agent was audible, any of these stopped it:

- Deepgram's `SpeechStarted`, which also fires on breaths, clicks and noise;
- any non-empty partial;
- any end of turn.

Transcript events for the caller's previous utterance could also arrive after agent playback had started.

**Decision.**

- **Onset only:** `SpeechStarted` never stops playback. While the agent is audible it records a candidate onset, the earliest one until the next agent turn starts or a barge-in happens. A real barge-in uses it as `t_barge_in_start`; otherwise it is dropped.
- **Confirmed words:** a partial, final or end of turn interrupts only if both hold:
  - it has at least `BARGE_IN_MIN_WORDS` words (default 2, range 1 to 10);
  - its first word starts at or after the turn's `t_playback_start`.

  ASR partials and finals carry the first word's audio offset (Deepgram `words[0].start`), mapped to the gateway clock through the per-frame receive times. Without an offset, the event must arrive at least 300 ms after playback start.
- **Held words:** an end of turn whose words do not qualify does not stop the agent. The words are stored as a caller turn and answered once the current agent turn ends, combined with any other held words. Their timestamps are the caller's real ones, so that answer's turn latency includes the wait.
- **Recorded source:** each barge-in records what confirmed it, as `turns.barge_in_source` (`partial`, `final`, `end_of_turn`). A CHECK constraint, added `NOT VALID` so older source-less `barge_in` rows survive the migration, keeps it set exactly for `barge_in` turns. `turn.timings`, `/talk` and `pnpm measure:m1` (`summary.by_barge_in_source`) report it.
- **Logging:** ignored candidates (`too_few_words`, `before_playback`, `speech_started_only`) at debug level; real barge-ins at info with source and word count. No transcript text at info.

**Trade-off.** A real interruption now waits for the second word, so it takes roughly 0.3 to 0.5 s longer before playback stops. In exchange the agent no longer interrupts itself on noise or stale events. `t_barge_in_start` still marks the first speech onset, so the measured barge-in latency includes that confirmation time and stays honest. `BARGE_IN_MIN_WORDS=1` trades back toward speed.

## Backpressure

Agent audio goes through a bounded queue (750 frames, about 30 s). A frame is written to the socket only while `bufferedAmount` is under 64 KB; otherwise the queue waits and retries every 10 ms. When the queue is full, new frames are dropped and counted rather than letting memory grow. Tests cover a stalled client (the queue stays at its cap) and slow TTS (the queue stays near empty).

## Timestamps

All five timestamps from AGENTS.md section 3 are taken with `Date.now()` on the gateway and stored as `timestamptz(3)` on the agent turn:

- `t_speech_end`: when the frame containing the caller's last speech arrived. The ASR reports the end of speech as an offset into the audio stream; the gateway keeps the receive time of each frame and maps the offset to the frame that contains it.
- `t_asr_final`: when the end-of-turn event arrived with the final transcript.
- `t_llm_first_token`: the first text delta.
- `t_tts_first_byte`: the first TTS audio chunk.
- **`t_playback_start`: when the first agent audio frame of the turn is written to the socket.** This follows the section 3 definition ("first agent audio byte sent"). It does not include network transit or the browser's 80 ms jitter buffer. The browser reports when audio actually starts with `playback.started`; the gateway accepts it and logs it at debug level but does not store it in M1.

Barge-in latency is `t_playback_stop - t_barge_in_start`: from the caller's speech onset, mapped to its frame's receive time, to `playback.stop` being sent. Both are stored on the interrupted agent turn. With Deepgram, onset detection happens inside Deepgram, so this number excludes Deepgram's own detection delay. That delay is part of what M4 will measure end to end.

## Measurement

`pnpm measure:m1` reads agent turns of browser calls (`calls.channel = 'browser'`, real mode by default) and writes `results/m1-browser-turns-YYYYMMDD-HHMM.json` (UTC). The file holds raw per-turn timestamps, nearest-rank p50 and p95 for turn latency and barge-in latency, the providers and model recorded on each call, the git commit, the machine and the exact command. Each call stores its providers in `calls.providers`, so fake and real data never mix. The label is always "browser", never "phone".

## Consequences

- The phone path (M3) only needs a mu-law to PCM bridge in front of the same session; the session code does not change.
- Barge-in quality in real mode depends on Deepgram's VAD and the browser's echo cancellation. Headphones avoid self-interruption.
- No auth in M1: every browser session belongs to the demo tenant.

## Revision 3 — Hold incomplete Deepgram turns

Deepgram uses 500 ms of acoustic silence for endpointing. Complete transcript segments can still end immediately on `speech_final`. When a finalized line looks incomplete, for example it ends in “this coming”, a partial scheduling phrase, or part of a phone number, the gateway holds the turn for up to 1.3 seconds after that fragment. Deepgram's endpoint and word-gap signals cannot end the turn during that window. New speech or interim words renew the window while the next final transcript arrives. The gateway extends the existing caller turn as more finalized text arrives and uses its ordinary end-of-turn triggers when the phrase is complete. If the caller stops mid-phrase, the continuation timer releases the buffered text.

The default acoustic endpoint adds 200 ms to the silence required for ordinary Deepgram speech-final turns. The longer wait applies to likely incomplete fragments and can also delay a reply to a caller who intentionally stops at such a phrase. These are configured waits, not measured response times. See [Deepgram endpointing](https://developers.deepgram.com/docs/endpointing).

An agent turn canceled before speaking keeps its existing `superseded` or `call_ended` reason in the stored timings. An LLM turn that finishes without any spoken reply or filler is a `provider_error`.

## Revision 4 — Shorter acoustic endpoint and earlier synthesis

[ADR 0006](0006-latency-round.md) restores Deepgram's 300 ms acoustic endpoint. The incomplete-fragment continuation window from revision 3 stays in effect. A pause after a phrase that looks complete can still trigger a reply. Real-mode scenario scoring will check for regressions.

The gateway sends the first substantial opening clause at a comma or the first complete sentence to TTS. When punctuation ends a token, a short idle window lets more text arrive before the gateway releases the sentence. Cartesia opens at call start and synthesizes complete chunks as they arrive.

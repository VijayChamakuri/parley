# ADR 0008 — Latency round 2: answer common tool results without a second model round

Accepted as a roadmap deviation approved by Vijay before M5. It uses the same providers and models at zero spend: no paid plans, no new providers, no model changes.

## Why

The committed [real-04 report](../../results/m4-bench-real-04.json) (Deepgram Aura TTS) shows that most turns use a tool, that turns with a tool are slower than turns without one, and that the model rounds around a tool call cost far more than running the tool. On an availability or booking turn the model is called twice: once to request the tool, and again to turn the tool's JSON result into a sentence. For the most common results that second sentence is predictable from the result alone.

Real-04 also failed two scenarios, 15-pause-time and 19-babble-noise. This ADR diagnoses them before changing anything else.

## Diagnosis of the real-04 failures

The diagnosis comes from the local Postgres rows of the real-04 calls (`calls.channel = 'sim'`, matched to `results/m4-sim-real-04.json` by provider call ID), the committed scenario files, and the simulator's audio code. Tool inputs and results are not stored (tool calls are logged by name and ok only), so they are inferred from the agent's words and the bookings table. Both failures trace back to how the simulator built the caller audio. Each also exposed a smaller agent-side gap.

### 15-pause-time: the inserted pause cut the word "Friday" in half

- **Script:** "I'd like a haircut this coming Friday at ten in the morning.", with `pause_mid_ms: 450`.
- **Transcript stored for the caller turn:** "I'd like a haircut this coming at ten in the morning." The word "Friday" is missing.
- **Agent:** it checked and booked Saturday, December 12 at 10 AM. The scorer reported `wrong_weekday`, which is correct.
- **Cause:** `insert_pause` in `sim/src/parley_sim/audio.py` splits the clip at the quietest 20 ms frame between 40% and 60% of its length. In the 15-pause-time clip that window contains no real silence. Its quietest frame (at 1376 ms) is the stop closure of the "d" inside "Fri-day": the frames on both sides carry speech energy, and the dip is only about 80 ms long. The simulator therefore played "Fri", 450 ms of silence, then "day", and the speech recognizer dropped the broken word. The scenario meant to test a pause between words, not a word cut in two.
- **Fix:** `insert_pause` now splits inside a run of silent frames: the longest run in the middle half of the clip, preferring the run nearest the center, falling back to the old rule only when no silent frame exists. No WAV changes. A regression test checks every scenario with a mid pause: the split point must fall in silence, with silence on both sides. It fails on the old rule for 15-pause-time.
- **Agent-side gap:** with no day in the transcript, the model picked one (Saturday) instead of asking. The booking procedure in the system prompt now says to ask which day when the caller has not named one, and never to choose a day for them. A prompt test covers the rule. Whether the model follows it can only be shown by a real run.

### 19-babble-noise: the background voices recited a competing phone number

- **Script:** "My name is Sam Reed, and my number is 317-555-0119.", with babble at 10 dB SNR.
- **Transcript:** "My name is Sam Reed, and my number is 317. 55550119." That is 11 digits with an extra "5", so it is not a valid US number.
- **Tools:** `book_appointment` returned `ok: false` with `invalid_phone`. The agent correctly asked the caller to repeat the number. The script has no further caller turn, so the call ended with `no_booking`. The scorer reported `wrong_outcome` and `booking_missing`, which is correct.
- **Cause:** the babble background mixes the first three other clips by file name. One of them is `01-haircut-specific-2.wav`: "My name is Sam Reed, and my number is 317-555-0101." With its seeded offset, that voice runs about 1.3 s ahead of the caller through the same sentence, so it recites "three one seven, five five five" while the caller says the same digits. The recognizer picked up one of the competing "five"s. A second talker reading a nearly identical phone number over the caller is not background chatter: no recognizer can tell which talker said which digit, and the gateway is right to refuse a number with 11 digits rather than guess which one to drop.
- **Fix:** babble is now built only from clips with no digits in their script line (the request lines), so background talkers no longer recite phone numbers. No WAV changes; the white and pink noise scenarios are unchanged. A regression test checks that no babble voice's line contains a digit; it fails on the old selection. Scenario 19's audio therefore differs from real-04, so its per-scenario latency is not comparable across that change.
- **Judgment call for review:** this changes the simulator's noise, not the gateway. The scorer is not wrong, and the agent's behavior was correct. The simulator's construction made the expected booking impossible. Vijay should confirm this is the intended meaning of "background speech".

## Changes and hypotheses

These are hypotheses. No latency claim is made until a committed real run measures them.

1. **Templated availability answer.** When a round's only tool call is `check_availability` and the result is unambiguous, the gateway speaks a short deterministic sentence built from the result and ends the turn without a second model call. A result is unambiguous when it has a `requested_start` and either `requested_start_available` is true, or it is false and `alternate_starts` has at least one time. The caller must also not have given a phone number yet (otherwise the model may go straight to booking). The available case confirms the service, day and time and asks for the caller's name and mobile number. The unavailable case names the one or two nearest alternatives in time order and asks whether either works. Days and times are the tenant's local wall-clock values from the tool result, in 12-hour form. The gateway then appends the tool result and an assistant message with exactly the spoken text to the history, so the next model turn sees a normal conversation. Every other case keeps the model round: tool errors, no alternatives, no requested time, more than one tool call, or a booking call. *Hypothesis:* availability turns lose one model round, the largest remaining cost on those turns.
2. **Templated booking confirmation.** `send_sms_confirmation` needs the booking id from `book_appointment`, so they always run in separate rounds. When a round's tool calls are only booking and texting calls, every call in it succeeded, and it sent (or had already sent) the text for a booking this call made, the gateway speaks a templated confirmation: name, service, day, time, that a text is on its way, and whether there is anything else. The history is appended the same way, and the final model round is skipped. Any failure keeps the model round. *Hypothesis:* booking turns lose their last model round.
3. **Flag.** `TEMPLATED_AVAILABILITY` (default `true`) turns both templated paths on. `false` restores the previous behavior exactly. The phrasing lives in one module, `apps/gateway/src/tools/templated-answers.ts`.
4. **Incremental prompt caching.** Each request now also puts a cache breakpoint on the last message, on top of the existing tool and system breakpoints. That is three of the four the API allows. Each request's `input_tokens`, `cache_read_input_tokens` and `cache_creation_input_tokens` are stored in the turn's `latency_details.llm_usage`. *Hypothesis:* a request that repeats the previous request's messages reads them from cache, and so reaches its first token sooner. The per-turn date and time block sits between the system breakpoint and the messages. It changes when the minute changes, which invalidates the cached history across that boundary; rounds within one turn share it. Prefixes below the model's minimum cacheable length are not cached at all.
5. **Filler and templated answers.** With the templated path on, the availability filler is not started early when a round asks only for availability. The normal filler timer still runs while the tool runs, and a templated answer that is ready first cancels it. If the filler did play, the templated answer is released to TTS no sooner than 300 ms after it, so the two are never released back to back. When a round cannot be templated, the early filler starts once the model is known to need another round.
6. **Reporting.** Each agent turn's `latency_details.answer_path` is `templated` or `model`. `pnpm bench:report` adds turn latency by path (templated, model with a tool, no tool) and the cache hit rate (requests that read from cache, and the share of input tokens read from cache). `pnpm bench:md` and the waterfall SVG show them when present. Older reports, which lack these fields, still render.

## Risks

- **Templated speech drifting from what the model would say.** A template cannot adapt to context. It might repeat details the model has just spoken, or miss a nuance in the request ("anything after lunch"). The template only covers results that answer the request outright and leaves everything else to the model. The available-case question assumes the next step is the caller's name and number, so the template is skipped once a phone number has been given.
- **Double speech.** Text the model spoke before calling the tool ("Let me check Saturday") is followed by the template, as it was followed by the second round before. The filler could precede the template; the rule in change 5 keeps the two from being released back to back.
- **History consistency.** The templated text is recorded as an assistant message after the tool result, keeping strict user and assistant alternation, with every tool call paired with its result. A barge-in during the templated answer keeps the same rule as a finished model round: the round is in the history. Tests check the message sequence after a barge-in.
- **Cache breakpoint cost.** Writing a cache entry costs more than plain input. If later requests do not read it, caching the history costs more. The stored usage shows whether it pays off.
- **Simulator changes.** The pause and babble fixes change the audio for scenarios 15 and 19. Their per-scenario numbers are not comparable with real-04.

## Measurement

Compare the next committed real run with real-04 (both on Deepgram Aura): turn latency by path, the model rounds per tool turn, cache hit rate, task success, and the agent text of templated turns. Fake runs verify behavior and scoring only.

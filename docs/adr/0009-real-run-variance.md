# ADR 0009 — Close out real-run variance before real-06

Accepted as a roadmap deviation approved by Vijay before M5. real-06 is the last real run before M5, so this round fixes every known cause of a failed or wobbly real call, not only the three real-05 failures. Everything here was built and verified with fakes at zero spend; no real provider was called. Each change below says how real-06 measures it. This ADR states no latency numbers: those belong to committed real runs.

## Audit of real-04 and real-05

**Source.** Every agent and caller turn of the 40 real calls (20 per run), read from local Postgres (`calls.channel = 'sim'`, matched by provider call ID to `results/m4-sim-real-04.json` and `results/m4-sim-real-05.json`). Tool inputs and results are not stored, so they are inferred from the agent's words and the bookings.

**Failures.** real-04 failed 15-pause-time and 19-babble-noise; ADR 0008 diagnosed and fixed both. real-05 failed:
- 05-first-beard;
- 09-outside-hours;
- 15-pause-time.

**Classes:**
- (a) a word lost from the caller transcript;
- (b) the agent asked for confirmation or information the caller already gave;
- (c) the agent chose a day or time the caller did not give;
- (d) the agent offered a day without a time;
- (e) the agent spoke a time or fact no tool result supports;
- (f) templated or filler speech that repeats or clashes with the model's own text;
- (g) a scorer verdict that disagrees with what a human would judge from the transcript.

| # | Scenario | Run | Turn | Class | Quote | Effect |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | 15-pause-time | real-04 | 1 | a | "I'd like a haircut this coming at ten in the morning." ("Friday" lost) | Failed (ADR 0008: the pause split the word) |
| 2 | 15-pause-time | real-05 | 1 | a | "I'd like a haircut this coming Friday at in the morning." ("ten" lost) | Failed |
| 3 | 19-babble-noise | real-04 | 3 | a | "my number is 317. 55550119." (an extra digit) | Failed (ADR 0008: a babble voice read a phone number) |
| 4 | 14-double-barge | real-05 | 1 | a | "this coming Tuesday ten in the morning" ("at" lost) | Near miss |
| 5 | 18-pink-noise | real-05 | 1 | a | "I'd like a beard trimmed coming Saturday" ("this" lost) | Near miss |
| 6 | 11-change-to-no-booking | real-05 | 1 | a | "this this coming Wednesday" (a word doubled) | Near miss |
| 7 | 05-first-beard | real-05 | 4 | b | "Thanks, Sam. Just to confirm, should I book the beard trim for 9 AM this Saturday, December 12?" | Failed |
| 8 | 15-pause-time | real-04 | 2 | c | "Let me check Saturday, December 12 at 10 AM" (no day was heard) | Failed |
| 9 | 09-outside-hours | real-04 | 2 | c | "Would you like me to check Saturday, December 12 at 10 AM instead?" | Near miss |
| 10 | 09-outside-hours | real-05 | 2 | d | "Would you like to try a different day, such as Tuesday, December 8, or another day this week?" | Failed |
| 11 | 09-outside-hours | real-04 | 2 | e | "Saturday, December 12 at 10 AM" offered with no tool result for Saturday | Near miss |
| 12 | 01, 02, 03, 08, 10, 11, 16, 17, 18 | real-05 | 2 | f | "Let me check Tuesday, December 8 for a haircut at 10 AM. Good news, 10 AM on Tuesday, December 8 is open for a haircut." (template repeats the model's time) | Near miss, 9 turns |
| 13 | 01, 02, 03, 04, 17, 18, 19 (turn 4); 10, 12 (turn 6); 14 (turn 8) | real-05 | see scenario | f | "One moment, let me check that. You're all set, Sam: ..." (filler and templated confirmation back to back) | Near miss, 10 turns |
| 14 | 01, 04, 05, 07, 16, 17, 18, 19 (turn 2); 10 (turn 4) | real-04 | see scenario | f | "One moment, let me check that. I can help with that. ..." (filler, then the model's own acknowledgement) | Near miss, 9 turns |
| 15 | 09-outside-hours | real-04 | 2 | g | Passed `alternative_not_offered` on an offer to *check* an unverified slot (row 11) | The text scorer was more lenient than a human |

**No other findings.** The other three failures (rows 2, 7, 10) are correct verdicts. Rows 1, 3 and 8 are real-04's, already handled by ADR 0008. No scorer verdict marked a good call as failed.

**Counts by class:**
- (a) 6 findings (3 failures);
- (b) 1 (failure);
- (c) 2 (1 failure);
- (d) 1 (failure);
- (e) 1;
- (f) 3 patterns over 28 turns;
- (g) 1.

Each class maps to a change below.

## Changes

### 1. Model determinism (`LLM_TEMPERATURE`): not added

**Diagnosis.** The Anthropic request sends no `temperature`. The gateway's SDK (`@anthropic-ai/sdk` 1.17.0) sends API version `2026-10-21` on every request, and its types no longer include `temperature`, `top_p` or `top_k`.

According to Anthropic's migration notes for that API version, a Messages request that sends any of the three gets a 400 error on every model, even at the default value. The configured model (`claude-haiku-5-5`) already accepted only the default sampling values on the older version.

**Change.** No `LLM_TEMPERATURE` setting: it could only make every request fail. Every request keeps the API default.

The exact API error text was not captured, because capturing it needs a paid request and this round is zero spend. If Vijay wants it on record, one minimal request during real-06 would show it.

Determinism on this API comes from the prompt and the gateway's own templates (changes 4 to 6), not from sampling.

**Test.** A params test checks that `buildAnthropicParams` sends none of the three fields.

**real-06.** Nothing to measure.

### 2. Dropped word after a pause (15-pause-time), class (a)

**Diagnosis.**
- **real-04** lost "Friday", which the old pause split in half (ADR 0008).
- **real-05** lost "ten". The pause now sits in a real silence, between "at ten" and "in the morning", so the lost word is the one *before* the pause, not after it.
- **Gateway check.** Four places were checked against exact message sequences:
  - `deepgram.ts`: finals, interims and `lastWordEndS`;
  - `end-of-turn.ts`: finals, partials and the continuation window;
  - how `call-session.ts` joins finals into the caller's words;
  - what happens when an end of turn fires between two finals.
- **No gateway loss.** The gateway forwards every word of every final and joins them in order. A final ending in "at" holds the turn open, so both segments form one turn. If an end of turn fires between the two finals, the second final supersedes the pending answer, and the whole sentence reaches the model.
- **What the data shows.** real-05 stored a single caller turn, "...Friday at in the morning.": the text of two finals joined around the pause, with "ten" in neither.
- **Same drop without a pause.** The near misses in rows 4 and 5 lost short words in mid-sentence with no pause at all. This is consistent with Deepgram itself dropping the word, not with the gateway.
- **What can't be shown yet.** No segment logs exist for those calls, so it is not yet proven whether an interim result ever contained "ten".

**Change.**
- **`LOG_ASR_SEGMENTS`** (default `false`) logs every Results message with `is_final`, `speech_final`, the transcript, and each word's start and end. It logs caller words, so it is for local diagnosis. With the synthetic callers of real-06, it can safely be turned on.
- **Detection of lost words.** The stream warns, with word counts only, in two cases: an interim word inside a final's span is missing from that final; or an interim word after one final is covered by neither that final nor the next ("asr words lost between finals").
- **Mitigation.** No gateway change can recover a word Deepgram never returns. Filling it in from an interim result could add words the final had correctly removed, so that waits for real-06's logs.
- **Smallest safe mitigation for now.** The prompt treats a day or time that sounds cut off, such as "at" with nothing after it, as missing: the agent offers times from `free_starts` instead of guessing.
- **What remains.** If the drop recurs, 15-pause-time can still fail. The scripted caller has no turn left to answer the question.

**Tests.**
- **Deepgram replays:** the 15-pause-time sequences replayed through `DeepgramAsr` against a fake socket:
  - both finals pass through, and a final ending in "at" holds the turn;
  - the lost-between-finals and lost-within-final warnings fire;
  - carried-over words don't trigger them, and the warnings never log words;
  - segment logging works only when the flag is on.
- **Session test:** a scripted ASR emits the split sequence, with and without an end of turn in between, and the full sentence must reach the LLM.

**real-06.**
- Run with `LOG_ASR_SEGMENTS=true` and read the "asr segment" and "asr words lost" log lines for 15-pause-time.
- If Deepgram's interim had the word, a recovery from interims becomes a data-backed next step.
- If Deepgram never returned the word, a word-hinting option or a changed endpoint is the next candidate (any spend first needs Vijay's OK).

### 3. Booking rules in the prompt, classes (b), (c), (d) and (e)

**Diagnosis.**
- **05-first-beard (row 7):** the agent offered 9 AM. The caller replied with a name and number, and the agent asked "should I book it?" instead of booking.
- **09-outside-hours (row 10):** the agent offered "a different day, such as Tuesday" with no time.
- **real-04 (row 8):** the agent chose a day the caller never said.
- **real-04 (rows 9 and 11):** it offered an unchecked Saturday slot.

**Change.** `buildSystemPrompt` now states each rule explicitly:
- a name and number after an offered time, without objection, is acceptance: call `book_appointment` at once and never ask "should I book it?";
- never re-ask for the service, day, time, name or number already given, and ask only for what is missing;
- never choose a day or time: ask for a missing day; offer times from `free_starts` for a missing time; treat a cut-off day or time as missing;
- never offer a day without a time;
- only speak times that came from a tool result in this call;
- on a closed day, offer one concrete time on `next_open_date` (change 4).

**Tests.** One prompt test per rule, plus a check that the procedure stays numbered in order.

**real-06.** 05-first-beard and 09-outside-hours outcomes, and the audit classes (b) to (e) re-run on real-06's transcripts.

### 4. Closed days (09-outside-hours), classes (d) and (e)

**Change.**
- **The tool result.** When the requested date has no opening hours (`open: false`), `check_availability` adds three fields: `next_open_date`, its spoken day, and its first free starts (up to the same 12). With a requested time, these are the 12 starts closest to it, in time order. The search looks up to 14 days ahead.
- **The template.** Behind `TEMPLATED_AVAILABILITY`, the gateway answers with the time inside the question, so the scorer and a human both hear a concrete offer: "We're closed on Sundays. Would 10 AM on Tuesday, December 8 work for you?" The offered time is the next-open start closest to the requested time, or the first start if no time was asked for.

**Tests.**
- **Tool result** against Postgres: a closed day with and without a requested time, and no next-open fields on an open day.
- **Template:** closest start, first start, no next open date.
- **Session:** a closed-day turn makes one model call, records the offer, and leaves the next request's history consistent.

**real-06.** 09-outside-hours outcome and its `offered_starts`.

### 5. Templated answer fixes, class (f)

**Ask only for what is missing.**
- **Before:** the available-time template always asked for name and number.
- **Now:** it asks for the name, the number, or both, whichever is still missing. The caller's earlier words are checked for "my name is ..." and for a phone-number shape.
- **Both known:** no template; the model books.

**No repeated time (row 12).** When the agent already named the requested time earlier in the turn ("Let me check Tuesday at 10 AM"), the template says "that time" instead of repeating the day and time.

**Filler gap as played silence (row 13).**
- **The problem:** `FILLER_GAP_MS` was counted from the filler's release to TTS, so callers heard the filler and the answer back to back.
- **Now:** a templated answer goes to TTS as soon as it is ready, in its own segment. Its audio is buffered until the filler's segment is done. Then `FILLER_GAP_MS` of silence frames are queued, followed by the answer. The gap is part of the audio stream, so the caller hears it whatever the TTS or send timing.
- **Why not wait:** an earlier draft of this change held the answer text until the filler's estimated playback end. That added the answer's TTS first-byte time on top of the gap, and needed an idle-detection heuristic and a safety timeout. Synthesizing during the filler hides the TTS time behind it.
- **Timing:** `t_answer_audio` is the answer's first real frame, after the silence.

**Row 14** (filler, then the model's own acknowledgement) is not changed. It comes from the model path, which the templated path now replaces for most availability and booking turns. Its effect on time to answer is measured by change 7.

**Scorer check.** Every template phrasing goes through `offersAlternative` and the structured offer check (change 6):
- the alternatives, single-alternative, short-form and closed-day templates count as offers;
- the available and confirmation templates do not.

**Tests.** Template unit tests for each branch, and session tests for asking only for the name. Session tests check that the answer text reaches TTS before the filler's playback ends, and that at least `FILLER_GAP_MS` of silence frames separate the filler's audio from the answer's. A mutation without the silence fails both.

**real-06.** Agent text of templated turns, the filler and answer spacing heard in recordings, and time to answer on the templated path.

### 6. Scorer robustness, class (g)

**Diagnosis.** `offersAlternative` matches wording. It passed real-04's 09-outside-hours on an offer to check an unverified slot (row 15).

**Change.**
- **The signal.** Each agent turn records `latency_details.offered_starts`: the times the agent spoke that appeared in that turn's `check_availability` results.
- **Which times count:** alternatives or free starts on the requested date (not the requested time itself), or any start on `next_open_date`.
- **Spoken times read:** "9:30 AM", "ten AM", "noon", and a bare "9:30" (both readings, matched against the tool's times).
- **How the scorer uses it:** when any turn of a call carries the field, it decides `offers_alternative`; calls recorded before this change fall back to the wording match.
- No other check changed.

**Tests.** Spoken-time parsing, the offer rules, and the scorer with old and new rows.

**real-06.** Alternative-offer verdicts on 08-slot-taken and 09-outside-hours now come from the structured signal.

### 7. Time to answer

**Change.**
- **The timestamp.** `latency_details.t_answer_audio` is when the first audio of the actual answer started playing: the templated answer, or the first model text after the last tool round. It is never the filler or a "let me check" line before the tool.
- **How the boundary is found.** The answer gets its own TTS stream (segment). A later segment's audio is buffered until the earlier ones finish, so segments play strictly in order, and the answer's first frame is exact. Frames go out faster than real time, so a frame's play time is the later of when it was sent and when the previous frame ends.
- **Interrupted turns:** if the answer never played, there is no answer time.
- **Reports.** `bench:report` adds `answer_latency_ms` (caller speech end to `t_answer_audio`): overall, and by path (templated, model after a tool, no tool). On no-tool turns it equals turn latency. `bench:md` and the waterfall show it when present; older reports render without it.

**Trade-off: TTS streams.**
- **Aura queues streams.** Deepgram Aura serves one stream at a time, so the answer's text is sent only after the previous stream's `Flushed`. This can delay the answer only if that wait outlasts the earlier audio's playback; time to answer would show it.
- **More flushes.** Each tool turn uses one more flush, still well under Deepgram's rate of 20 a minute for a normal call.

**Tests.**
- **Reports:** fixed timestamps for each path, plus old reports rendering.
- **Session:** on each path, the answer time is the first frame after the earlier text's audio.

**real-06.** Time to answer by path, beside turn latency.

### 8. Barge-in

**Trace.**
- **No await before stop.** Barge-in runs synchronously from the ASR event: it confirms the words, then stops the turn. That sends `playback.stop` (on the phone, an immediate Twilio `clear`), clears the outbound queue, aborts the LLM, and cancels every TTS stream of the turn. There is no `await`, sleep or queued TTS work before `playback.stop`.
- **Template wait.** The sleeps in the templated wait and the filler gap are on the model side and abort at once.
- **What the trace found: the onset rule.** A barge-in needs words whose first word starts after playback start. The simulator starts its interruption 60 ms after the first agent frame. Deepgram's word start estimates can land a little earlier, before playback start, and then every interim of that segment is rejected. Barge-in waits until Deepgram opens a new segment.
- **The data fits.** real-05's slower barge-ins were in 14-double-barge on templated answers. The rise is consistent with one extra ASR segment.

**Change.**
- **Tolerance.** Words that start up to `BARGE_IN_START_TOLERANCE_MS` (250 ms) before playback start now count. The caller's previous utterance starts well over a second before playback, so it is still excluded.
- **Stage recorded.** Each barge-in stores `latency_details.barge_in_stage`: `filler`, `template_wait` (a templated answer buffered behind the filler, its audio not yet playing), `templated_text`, `model_text` or `other`. The barge-in log line carries the stage and how many word events were rejected as starting before playback.

**Tests.**
- **Tolerance:** words starting just before playback interrupt; words starting well before do not. A mutation without the tolerance fails.
- **Template wait:** a barge-in while the answer is buffered behind the filler sends `playback.stop`, cancels every TTS stream at once (the filler's and the answer's), never plays the answer, and records `template_wait`.
- **Templated text:** a barge-in during the templated text records `templated_text`.

**real-06.** Barge-in latency with its stage and early-word rejections per barge-in.

## Risks

- **Prompt rules.** These may make the model ask more often, for example when it treats a garbled time as missing. The scenario turn limits catch extra turns.
- **Template wait.** The answer can start later than before; time to answer measures it.
- **Barge-in tolerance.** It accepts slightly earlier words, so a caller who starts talking just as the agent starts now interrupts it. That is the intended behavior.
- **Structured offers are stricter than wording.** An offer spoken in a form the time parser misses would fail; the parser covers digit, word, noon and bare clock forms.
- **One more TTS stream per tool turn** (change 7).

## Measurement

real-06 runs the same 20 scenarios on Deepgram Aura with `LOG_ASR_SEGMENTS=true`, then:

- **Audit classes:** re-run the (a) to (g) audit on its transcripts;
- **Failures:** check that 05-first-beard and 09-outside-hours pass, and read the ASR log lines for 15-pause-time;
- **Report fields:** read time to answer by path, `offered_starts`, and barge-in stages from the report and the turns.

## Amendment: interim recovery and bench date

Added after the first real check of this round, on main at 9e0c861. 15-pause-time ran 3 times with `LOG_ASR_SEGMENTS=true`, and all 3 calls showed the same sequence:

1. A `speech_final` final, "I'd like a haircut this coming Friday at", whose last word ends at 7.34 s.
2. An interim, "ten in the morning.", with "ten" at 7.63 to 8.03 s.
3. A `speech_final` final, "in the morning.", whose "in" starts at 7.87 s. "ten" is gone.

The other two calls had the same gap: "ten" at 7.83 s with the final starting at 8.07 s, and "ten" at 7.13 s with the final starting at 7.37 s. The model never received a time. The detector from change 2 missed it, because "ten" appeared only in an interim after the first final, between that final's end and the next final's first word, a window it did not check.

**Interim recovery** (`ASR_INTERIM_RECOVERY`, default true):
- **When a final arrives,** the Deepgram stream takes words from the latest interim (since the previous final) that start at or after the previous final's last word end minus 0.05 s. The previous final's end is unset at stream start and after `UtteranceEnd`, and then nothing is recovered. Each word must also start before the new final's first word, and the final must not already have it: no final word starts within 0.05 s of it, and no final word with the same text starts within 0.5 s.
- **Those words go in front of the final's words and text,** in interim order, before `onFinal` and the end-of-turn gate see the final. No word is invented or reordered.
- **Alignment:** the words must be one contiguous run in the latest interim, and the interim word right after that run must match the final's first word by normalized text; otherwise none are recovered and the stream warns "asr words lost before final" with the count, so a corrected and re-timed word (interim "for", final "four") is not put back as a duplicate.
- **Cap:** at most 3 words. If more qualify, none are recovered and the stream warns "asr words lost before final" with the count.
- **Logs:** "asr recovered words" at info with the count only. The words go to debug only with `LOG_ASR_SEGMENTS=true`.
- **Upper bound on the word's start, not its end.** The brief bounded the recovered word's end by the final's first word start plus 0.05 s. In the logged call 1, "ten" ends at 8.03 s in the interim, after the final's "in" starts at 7.87 s, because Deepgram re-times words between interim and final. An end bound would recover nothing in that call, so the bound is that the word starts before the final's first word.

**Detector:**
- **New window:** interim words between the previous final and the new final's first word. It warns "asr words lost before final" with a count when recovery is off or the words exceed the cap.
- **Digits:** before comparing interim and final word counts, each run of spelled digits (zero to nine, oh) and numerals counts as one token on both sides. "three one seven five five five" against "317555", and "zero one one" against "0115.", no longer warn.

**Bench date** (`PARLEY_CALENDAR_DATE`, with `PARLEY_BENCH`):
- **The problem:** runs on different days resolve "this coming Friday", "tomorrow" and closed days differently, so the same scenario can test a different path on each run.
- **What it does:** a pinned date makes the tools and the per-turn system context see that date at the current local wall-clock time in the tenant's time zone. The call session's clock and every latency timestamp stay real.
- **Safety:** the gateway refuses `PARLEY_CALENDAR_DATE` at startup unless `PARLEY_BENCH=true`. A simulator call can pin its date with the `calendarDate` stream parameter, but only on a local call (no `cf-connecting-ip` header) to a gateway with `PARLEY_BENCH=true`. Any other call is refused. Production never sets `PARLEY_BENCH`.
- **Defaults:** `pnpm bench`, `pnpm phone:sim` and `parley-sim run` pin Wednesday 2026-12-09 unless given `--calendar-date YYYY-MM-DD` or `--calendar-date today`. Both simulators check `/readyz` first and say when the gateway lacks `PARLEY_BENCH=true`.
- **Recorded:** the simulator prints the date in its run header and writes `calendar_date` to its results JSON. `bench:report` copies it into the report, and `BENCHMARKS.md` notes that runs pin the date.
- **New script:** `pnpm bench` starts a bench gateway on port 18788, replays the scenarios, scores them and stops the gateway. CI uses it.

**Prompt:** rule 5 now says that when the caller names a day that is today or a day the shop is closed, the agent does not ask which day they meant. It checks that day, says the shop is closed, and offers a time on `next_open_date` in the same reply. The closed-day template already did this. The rule covers the model path when the template does not apply.

**Tests:**
- **Recovery:** the three logged sequences, replayed through the Deepgram stream. Only the times the logs give are exact; the other word times are filled in around them. Each final reaches the session as "ten in the morning.".
- **No recovery:** when the final already covers the interim, for a word from before the previous final, past the cap (with a warning), and with the flag off (with a warning).
- **Digit collapse:** the two cases above, plus a missing real word next to a numeral that still warns.
- **Pinned date:** tools see it (the day before it is `in_the_past`), and so does the system context, while latency timestamps stay real. The config refuses it without `PARLEY_BENCH`, and media refuses a call that pins it.
- **Sunday:** "this coming Sunday" said on a pinned Sunday gets a Tuesday time, on both the templated and the model path.

**real-06:** in 15-pause-time, the "asr recovered words" count and the caller turn text. In the rest of the run, any "asr words lost before final" warnings.

## Outcome: real-06

real-06 ran all 20 scenarios in real mode at `22df5f4` (Deepgram ASR, anthropic (claude-haiku-5-5), deepgram-aura (aura-2-thalia-en)) with the calendar date pinned to 2026-12-09. It passed 20/20. The date was pinned for the bench only: the bench gateway ran with `PARLEY_BENCH=true`, and live calls use the real date. [Results JSON](../../results/m4-bench-real-06.json), simulator JSON `results/m4-sim-real-06.json`, and the table in [BENCHMARKS.md](../../BENCHMARKS.md).

**Check before it:** three 3-call runs, check-4 to check-6, of 05-first-beard, 09-outside-hours and 15-pause-time, on the same commit and date, passed 9/9. Their JSON stays local and is not committed.

**Interim recovery:** it fired in the 15-pause-time calls, by the gateway's "asr recovered words" log lines. The reports do not record transcript text or recovery counts. In all four of those calls (check-4 to check-6 and real-06), the stored booking is the expected haircut on Friday at 10:00.

**Latency** (nearest rank, from `results/m4-bench-real-06.json`):
- **Turn latency:** p50 2256 ms and p95 2969 ms (n = 42).
- **By path:** templated p50 2397 ms and p95 2969 ms (n = 31); model answer after a tool p50 1680 ms and p95 3020 ms (n = 4); no tool p50 1842 ms and p95 2717 ms (n = 7).
- **Time to answer:** p50 4784 ms and p95 7326 ms (n = 41); templated p50 4800 ms and p95 8308 ms (n = 30); model answer after a tool p50 5480 ms and p95 5733 ms (n = 4).
- **Barge-in latency:** p50 1082 ms and p95 1151 ms (n = 4).
- **Waterfall:** ASR finalization p50 591 ms and p95 692 ms (n = 44); LLM first token p50 891 ms and p95 1934 ms (n = 42); TTS first byte p50 373 ms and p95 1207 ms (n = 42).
- **Prompt cache:** 57 of 58 requests read from cache.

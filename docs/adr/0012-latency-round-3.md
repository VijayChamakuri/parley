# ADR 0012 — Time to first audio and time to answer

Accepted. This round ran after M6. The published real-06 baseline has 20/20 task success and 42 measured turns. Time to first audio was 2,256 ms p50 and 2,969 ms p95, above the 800 and 1,500 ms targets. Time to answer was 4,784 ms p50 and 7,326 ms p95. The 31 templated turns had medians of 2,397 ms to first audio and 4,800 ms to answer. They still wait for the first model round and tool before the template is available. [Committed real-06 report](../../results/m4-bench-real-06.json)

| Stage | real-06 p50 (ms) | real-06 p95 (ms) |
| --- | ---: | ---: |
| Speech end to turn decision | 622 | 1,085 |
| Model request to first text | 1,280 | 2,222 |
| First text to TTS release | 20 | 362 |
| TTS release to first audio | 142 | 525 |

## Changes and hypotheses

| Change | Hypothesis and real-07 measurement |
| --- | --- |
| Record model milestones | Raw stream starts, first text, complete tool block and message stop should distinguish a slow response start from a slow tool input. Compare the three request latency distributions, output tokens and requests with thinking blocks. Anthropic reports total output tokens and thinking blocks. Parley keeps block counts and discards thinking text from telemetry. |
| Record each endpoint and shorten the complete-sentence wait | Complete punctuated lines can close sooner. Compare speech-to-decision and last-final-to-decision by trigger. Check the pause and contact scenarios for incomplete answers. |
| Start tools at their completed block | Overlap tool work with the end of the model message. Compare tool-ready to message-stop time and the answer waterfall on tool paths. Keep the full assistant message from the SDK on normal completion. If interrupted, pair the completed prefix with the results of the tools already started. Transfer and voicemail still wait for the message to finish. |
| Configure effort, thinking and reply token cap | Less thinking and a voice-sized output limit may reduce the model round. Compare request timings, output tokens, thinking blocks and scenario success. |
| Speculate at a complete-sounding final | A request begun during the decision window may have its response ready sooner. Buffer it until the gate adopts it. Compare time to first audio and the number of discarded requests. Aborted requests can still consume provider credits. |
| Keep Aura warm and release natural clauses | A warm socket and earlier text release may cut time to first synthesis. Compare text-to-TTS p95 and synthesis time. The test compares the first-release p95 with a fake TTS and early clauses on and off. |
| Release templates as ready and constrain filler | A returned result cancels its filler timer. A template goes to TTS when built. The gap applies if the filler has queued or playing frames when answer audio becomes available. Compare answer latency by path and the templated answer waterfall. |

The benchmark preserves both latency definitions. Time to first audio includes a genuine reply or tool filler. Time to answer starts at the same speech end and ends at the actual answer's audio. The answer waterfall reports speech to decision, the first model round, tool execution, answer audio waiting behind filler, and answer TTS synthesis. The stages can overlap and their percentiles are calculated independently. Older reports render using their available fields. On speculative turns the detailed model stage starts at the later of request dispatch and the turn decision, with the pre-decision head start reported separately and the raw dispatch retained in the request timing.

## Risks and rollback

A pause after an apparently complete sentence can still be mistaken for an endpoint. A speech onset during the short timer restores the normal deadline measured from the last final, while a partial with words cancels that timer and incomplete scheduling or contact phrases retain the continuation window. Speculation can only run while listening with current history and without pending tools, and nothing can leave its buffer before the endpoint. Early tool execution can commit a valid tool before a subsequent interruption. Each complete tool-call ID runs once and its result is paired with the matching assistant block. A discarded request is stored with the next turn. If the call ends first, its timing stays on the call.

Use the rollback values in the [guide](../guide.md#latency-settings) to restore the M6 response behavior while keeping telemetry. The existing Claude Haiku 5.5 model accepts disabled thinking at high effort or below. Claude Sonnet 5.5 uses `between_tools` to skip up-front thinking. Models without an applicable setting keep their API default. An empty effort value still sends no effort. [Claude Messages effort](https://platform.claude.com/docs/en/build-with-claude/effort) and [thinking options by model](https://platform.claude.com/docs/en/build-with-claude/thinking)

Tests and CI use fake providers. Development of this round used no provider credits.

## Outcome

real-07 ran after the latency changes merged. Both reports used the same pinned calendar date. [real-06 report](../../results/m4-bench-real-06.json) · [real-07 report](../../results/m4-bench-real-07.json)

| Metric | real-06 | real-07 |
| --- | ---: | ---: |
| Task success | 20/20 | 17/20 |
| Time to first audio p50 | 2,256 ms | 1,586 ms |
| Time to first audio p95 | 2,969 ms | 4,971 ms |
| Time to answer p50 | 4,784 ms | 6,263 ms |
| Time to answer p95 | 7,326 ms | 14,194 ms |

Median time to first audio improved and p95 increased. Time to answer got slower at both percentiles. Real-06 remains the best run for task success.

- **`12-barge-change-service` and `19-babble-noise`.** The ASR split each phone number into two finals, leaving `my number is 317.` in the first. The second final was `555-0112.` in scenario 12 and `555-0119.` in scenario 19. The 1,300 ms continuation window expired before the second final, and the agent asked for the full number. The remaining digits arrived in a separate caller turn. The simulator ended each call before the agent could complete a booking.
- **`02-beard-specific`.** The benchmark pins the date and uses the actual local time of day. This call ran at 8:19 PM local, so the agent treated the pinned Wednesday as already closed. This is a benchmark setup flaw.

The phone-number handling and benchmark clock fixes will follow in a separate PR.

## Fixes after real-07

- **Split phone finals.** Scenarios 12 and 19 logged continuation endpoints on the initial area code. Trailing phone fragments now get `PHONE_CONTINUATION_MS` (default 2,500), and other incomplete phrases keep the 1,300 ms window. Speech starts and interim words renew the active window. A seven-digit local final is complete. A final that arrives before the gateway sends the first frame of a reply to a partial number cancels that reply and combines both fragments into one caller turn. Fake ASR tests cover the long continuation, its bound and the unheard reply.
- **Wait from end of turn to request.** The outliers were real playback waits, not requests timed from the wrong model round. In scenario 07, turns 4 and 6 waited 9,073 and 22,125 ms. The ASR had split the original question after “this,” and both later turns waited behind an earlier reply. The split-number follow-ups in scenarios 19 and 12 waited 7,608 and 5,332 ms. The gateway holds a trailing “this” in an unfinished statement and releases a completed question such as “Can I book this?” or a question naming a weekday. The fake ASR replays scenario 07’s fragments. Request timing still includes any genuine wait behind playback. [Real-07 turn data](../../results/m4-bench-real-07.json)
- **Bench clock.** The date-only clock made scenario 02 see the pinned day after closing. The gateway starts the pinned date at `PARLEY_CALENDAR_TIME` (default 10:00 in the tenant’s zone) and advances it by real time elapsed since gateway startup. Only tools and model context see the pinned clock. Tests start the gateway clock at a real 8 PM and verify that the model and tools see the morning. The simulator records the configured start reported by the gateway, and older results still render.
- **Templated answer latency.** Real-07 recorded a 1,391 ms median from the templated text release to its first TTS byte. The slow template turns carried long preliminary model speech, with no filler on those turns. Aura serializes synthesis on its socket, and playback also queues the template audio behind that speech. The gateway probes for `check_availability` for up to `TEMPLATE_HOLD_MS` (default 300) from the first text delta. Only an availability tool that starts within that window can keep text held until the template decision. Otherwise the gateway releases the buffered text and streams the rest, including idle sentence flushes and early clauses. A later tool still follows the already streamed text, and setting the window to zero streams it immediately. Fake tests cover early and late availability, no-tool streaming and the zero setting. The filler, clause splitting and warm socket defaults stay the same. [Real-07 answer waterfall](../../results/m4-bench-real-07.json)

Real-08 measured these changes after merge. Only fakes were used in this fix round.

## Outcome after fixes (real-08)

real-08 ran at `53f4b07`, after the fixes merged, with the calendar pinned to 2026-12-09 at 10:00 in the tenant’s time zone. [real-06 report](../../results/m4-bench-real-06.json) · [real-07 report](../../results/m4-bench-real-07.json) · [real-08 report](../../results/m4-bench-real-08.json)

| Metric | real-06 | real-07 | real-08 |
| --- | ---: | ---: | ---: |
| Task success | 20/20 | 17/20 | 20/20 |
| Time to first audio p50 | 2,256 ms | 1,586 ms | 1,891 ms |
| Time to first audio p95 | 2,969 ms | 4,971 ms | 2,910 ms |
| Time to answer p50 | 4,784 ms | 6,263 ms | 2,454 ms |
| Time to answer p95 | 7,326 ms | 14,194 ms | 10,226 ms |
| Templated `answer_tts` p50 | not recorded | 1,391 ms | 174 ms |
| `eot_to_llm_request` p95 | 10 ms | 7,608 ms | 0 ms |
| `eot_to_llm_request` max | 19 ms | 22,125 ms | 10,274 ms |
| Barge-in p50 | 1,082 ms | 1,249 ms | 1,380 ms |

Time to first audio is the turn latency defined in CONTRIBUTING.md. Real-06 predates the answer waterfall, so it has no templated `answer_tts` value.

Goals met:

- Task success is back to 20/20.
- Time to first audio p95 is the lowest of the three runs, and time to answer p50 is the lowest of the three runs.
- The templated `answer_tts` median dropped from 1,391 ms to 174 ms, and `eot_to_llm_request` p95 fell from 7,608 ms to 0 ms.

Goals not met:

- The turn latency goal is not met. Real-08 time to first audio p50 is 1,891 ms against the 800 ms goal, and p95 is 2,910 ms against the 1,500 ms goal.
- Real-07 keeps the lowest time to first audio p50 (1,586 ms), but it failed 3 of 20 scenarios.

Open risks:

- **Answer latency tail.** Time to answer p95 is 10,226 ms, above real-06’s 7,326 ms, and the maximum is 22,322 ms. The maximum is a templated answer in `02-beard-specific` whose `answer_tts` stage took 8,949 ms.
- **Barge-in.** The barge-in p50 is 1,380 ms (n = 4), slower than real-06’s 1,082 ms and far above the 200 ms goal.
- **`eot_to_llm_request` outlier.** One turn in `13-barge-no-booking` waited 10,274 ms between its end of turn and its model request, although p95 is 0 ms.

Latency round 3 is closed; no further real runs are planned.

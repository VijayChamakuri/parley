# ADR 0006 — Latency round before M5

Accepted as a roadmap deviation approved by Vijay. Parley will investigate responsiveness before adding M5 tenancy and compliance. The committed [real-03 report](../../results/m4-bench-real-03.json) provides the baseline and shows room for improvement across end of turn, model response, and speech synthesis.

## Measurement

Compare real-03 and the owner's real-04 run using the same scenarios and providers. The comparison includes turn latency, per-stage distributions and sample counts, barge-in, and task success. Turn latency continues to mean caller speech end to the first agent audio frame sent. Fake runs verify functionality and scoring. Performance conclusions require a committed real run.

The report records each turn's first text release, including filler, and omits text-to-release on filler turns. Model request to first text can include tool rounds on a turn where the model calls tools before speaking. Tool model time sums the model rounds that invoke tools. Tool execution sums their execution windows, up to interruption if a tool is still running. These metrics overlap the response path and have their own sample counts. The report distinguishes turns with tools from turns without them.

The older wall-clock waterfall measured ASR finalization at the gateway's turn decision. The new report records final transcript arrival and the decision separately. Compare speech-to-decision against the earlier ASR bucket, and use total turn latency for the end-to-end comparison.

## Changes and hypotheses

- **Finer waterfall.** Recording the endpoint decision, model request, first text, and first text sent to TTS should distinguish detection, request preparation, generation, buffering, and synthesis. Tool time is reported separately because it can overlap speech generation and playback.
- **Endpointing.** Restoring the prior Deepgram acoustic endpoint with the incomplete-fragment guard should let completed requests proceed sooner while protecting pauses in scheduling and contact details.
- **First release.** A complete first clause or an idle punctuation boundary should get meaningful text to TTS sooner. Later chunks can continue to follow full sentence boundaries.
- **Prompt.** A short acknowledgment before the details should give the splitter an earlier natural boundary and preserve concise spoken replies.
- **Connections and caching.** Opening Cartesia during call startup and reusing the Anthropic client should reduce connection setup on the response path. Keeping the tool definitions and system instructions stable should allow later rounds to reuse their cached prefix when the provider caches it.
- **Tool turns.** Starting an acknowledgment as soon as the model requests availability after using the configured silence budget should let the caller hear progress while the tool runs. Booking decisions still depend on the tool result.

The gateway constructs one Anthropic client at app startup and opens Cartesia when it claims a call. The first Anthropic request can still establish a connection. Prompt cache hits depend on the existing model's minimum prefix length. This round uses the existing providers and models with one model request per round. Verify with fakes and leave real-04 to Vijay.

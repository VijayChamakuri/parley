# ADR 0005 — Scripted phone simulations and benchmark reports

Accepted for M4.

## Replay through the phone transport

The Python client exercises the same bidirectional media protocol as Twilio. It signs a Stream token locally, paces 20 ms mu-law frames, and acknowledges playback marks after the queued audio duration. It treats marks returned by a clear as canceled. An interruption is scheduled relative to the first frame of the current reply. For a double interruption, the second timer starts on the new reply after the first clear.

Twenty JSON scenarios specify the speech, pause and interruption timing, background, and expected outcome. The TypeScript scenario schema exports the JSON Schema used by Python. The committed WAVs use Cartesia library voices Katie, Daniel, and Lauren from the text in the scenario files. The simulator mixes seeded white or pink noise, or other synthetic caller clips for babble, at runtime. Replays use the same clips across provider modes and make no caller-synthesis requests.

Each simulation call uses an isolated tenant with the demo hours and services. The slot-taken fixture adds an overlapping booking to that tenant. Ordinary demo data and previous results stay available. Simulated calls use the `sim` channel and always use fake SMS. The gateway accepts simulator mode only on loopback and checks that it matches the provider mode before starting a call.

## Evaluation

With fake providers, ASR emits the scripted caller lines and the fake LLM drives the actual booking tools. A passing run checks transport, turn handling, tools, persistence, and scoring. Real mode uses the same audio with real ASR, LLM, and TTS. It requires an explicit mode and call cap, plus approval to use existing credits. Fake scenario transcripts are ignored in real mode.

The scorer joins the simulator CallSid to the persisted call. It checks transport completion, provider mode, outcome, the booking's service and local weekday and start time, the maximum agent turn count, and forbidden side effects. It also checks requested interruptions against stored barge-in turn endings and clear events. For the alternate-slot scenarios it looks for a concrete day or time in the agent’s offer, including questions such as “Would Tuesday at 10 AM work for you?” The wording check is a heuristic. A missing call or a failed scenario fails the command while preserving its report.

Turn latency is gateway playback start minus caller speech end. Barge-in latency is playback stop minus caller speech onset. Each percentile uses the value at rank `ceil(p × n)` in ascending order, with `p` expressed as a fraction. Each metric counts only observations with both required timestamps. The report stores the simulator events, persisted timestamp inputs, sample counts, commit IDs, and exact commands. Stage medians are computed independently.

## Publication

CI runs all scenarios with fakes and uploads both JSON reports. Fake results are regression evidence and stay out of the published benchmarks. Markdown and SVG generation reads committed real-mode reports from Git. Until a real report is committed, the Markdown shows placeholders. Real PSTN calls and deployment are out of scope. LLM-generated caller personas can extend the scripted corpus in a later milestone.

# ADR 0004 — Local phone media and recordings

Accepted for M3.

## Scope

Parley adds Twilio bidirectional Media Streams to the existing receptionist pipeline. The Twilio trial account blocks Stream and has no owned number, and a real call needs a paid account, so M3 uses a local media simulation for acceptance. A real phone call and Fly.io deployment are out of scope for this milestone. A real call needs a paid Twilio account. The paid-account setup stays documented with a temporary Cloudflare quick tunnel into the Mac. M3 requires no Twilio spend or public deployment.

M3 acceptance is a local `pnpm phone:sim` with Deepgram, Anthropic Haiku, and Cartesia. The synthetic caller asks for an appointment. Its reply, transcript, and recording appear under a phone-channel call in the dashboard. CI runs the same transport with fakes.

## Transport and admission

- Browser audio stays PCM s16le at 16 kHz. Phone sessions carry G.711 mu-law at 8 kHz, which Deepgram and Cartesia accept directly. The gateway sends headerless 20 ms media frames. The first outbound frame sent is `t_playback_start`.
- `POST /twilio/voice` verifies Twilio's signature using the configured HTTPS origin and the received path and form fields. It returns `Connect/Stream` with a 60-second HMAC token bound to the CallSid and any E.164 caller number. `/twilio/media` checks the token before starting providers or saving a call. Anonymous or non-phone caller IDs leave the stored number empty.
- A unique provider CallSid lets one stream own the call and recording. A duplicate event on its socket is ignored. A second socket for the same CallSid leaves the original stream in charge and closes. The simulator generates its own CallSid and token and connects over loopback.
- Twilio marks acknowledge queued audio and end phone turns. A confirmed barge-in sends `clear`, cancels generation, and disregards echoes for canceled marks. The gateway reserves time for a short goodbye before `MAX_CALL_SECONDS` and closes the stream at the limit.
- Requests marked by Cloudflare are limited to the two Twilio paths regardless of Host. The dashboard listens on loopback and masks the caller number to its last four digits.

## Disclosure and storage

The first agent turn says “Hi, thanks for calling. This call may be recorded. How can I help you today?” The introductory sentence and recording notice play before barge-in is enabled. This is a fixed TTS turn, so caller and LLM timing fields are empty. Recording-consent rules vary by state. This ADR is not legal advice.

The gateway records both tracks directly and incurs no Twilio recording fees. A stereo WAV stores caller audio on the left and agent audio on the right at 8 kHz PCM. It aligns frames on the gateway clock, fills gaps with silence, and estimates the agent playback cut when `clear` is sent. It cannot measure exactly what the caller heard over the network. The default is a private local file under `data/recordings`, with optional S3-compatible storage. The recordings table has a tenant-matching call foreign key and one row per call. A storage failure marks the call failed and logs its internal call ID. The local dashboard reads recordings for the demo tenant through its audio route. Recording retention and authenticated access are M5 work.

Protocol and tunnel references. [Twilio Media Streams messages](https://www.twilio.com/docs/voice/media-streams/websocket-messages), [Twilio request signatures](https://www.twilio.com/docs/usage/security), [Cloudflare quick tunnels](https://developers.cloudflare.com/tunnel/get-started/quick-tunnels/).

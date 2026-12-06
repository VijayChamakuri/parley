# parley-sim

The simulator replays scripted speech over Parley's Twilio Media Streams WebSocket. It uses Python 3.12 and the `websockets` package. From this directory:

```zsh
uv sync
uv run parley-sim --version
uv run parley-sim health
uv run ruff check .
uv run pytest
```

`health` reads `PARLEY_GATEWAY_URL` and defaults to `http://localhost:8788`. For scenario replays, start the gateway with `PARLEY_PROVIDERS=fake` and a `TWILIO_STREAM_TOKEN_SECRET` in the repo-root `.env`. Shell values override the file. The media client connects to loopback on `GATEWAY_PORT`, which defaults to 8788.

```zsh
uv run parley-sim run --mode fake --scenarios all --run-id local-fake
```

Use a fresh run ID for each replay. Select cases with comma-separated IDs, such as `--scenarios 08-slot-taken,14-double-barge`. The default cap is 20 calls and the hard cap is 40. Keep the gateway and client on the same provider mode. Use `--mode real --max-calls N` only with approval to use existing voice credits.

The replay reads the shared scenario JSON and the Cartesia-generated WAVs under `audio/scenarios`. White noise, pink noise and babble are mixed in memory. Babble uses other callers' request lines only, never lines with phone numbers. A mid-utterance pause is inserted inside a silent run, so it never splits a word (ADR 0008). It writes `../results/m4-sim-RUN_ID.json` with frame, mark, clear, and caller turn times. From the repo root, score that run with `pnpm bench:report --run RUN_ID`.

Runner commands never generate speech for the caller. To estimate the input needed for missing WAVs, use `pnpm sim:voices --dry-run` from the repo root. After approval, use `pnpm sim:voices --mode real --max-chars APPROVED_CHARS`. The command prints what it will synthesize and skips existing files. Commit generated caller fixtures with the scenarios.

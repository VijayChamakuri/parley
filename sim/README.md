# parley-sim

The Parley call simulator. In M0 it only has a CLI skeleton:

```
uv run parley-sim --version
uv run parley-sim health
```

`health` calls the gateway `/healthz`. The URL comes from `PARLEY_GATEWAY_URL` (default `http://localhost:8788`).

Synthetic callers, personas and scenarios arrive in M4. See ../AGENTS.md.

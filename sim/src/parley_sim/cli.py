"""parley-sim command line interface."""

from __future__ import annotations

import argparse
import asyncio
import datetime
import json
import os
import re
import shlex
import subprocess
import sys
import urllib.error
import urllib.request

from parley_sim import __version__
from parley_sim.audio import load_caller_audio
from parley_sim.client import run_call
from parley_sim.scenarios import ROOT, RUN_ID, load_scenarios

DEFAULT_GATEWAY_URL = "http://localhost:8788"
GATEWAY_SERVICE = "parley-gateway"
# Runs pin the calendar date the agent sees (a Wednesday), so day words and
# closed days resolve the same in every run. Matches DEFAULT_BENCH_CALENDAR_DATE.
DEFAULT_CALENDAR_DATE = "2026-12-09"
CALENDAR_DATE = re.compile(r"\d{4}-\d{2}-\d{2}")


def gateway_url() -> str:
    return (os.environ.get("PARLEY_GATEWAY_URL") or DEFAULT_GATEWAY_URL).rstrip("/")


def check_health(base_url: str, timeout: float = 3.0) -> tuple[bool, str]:
    """Call GET /healthz. Returns (ok, human readable detail)."""
    url = f"{base_url}/healthz"
    try:
        with urllib.request.urlopen(url, timeout=timeout) as resp:
            body = resp.read().decode("utf-8", errors="replace")
            status = resp.status
    except urllib.error.HTTPError as err:
        return False, f"{url} returned HTTP {err.code}"
    except (urllib.error.URLError, TimeoutError, OSError) as err:
        reason = getattr(err, "reason", err)
        return False, f"{url} unreachable: {reason}"

    if status != 200:
        return False, f"{url} returned HTTP {status}"
    try:
        payload = json.loads(body)
    except json.JSONDecodeError:
        return False, f"{url} returned a non-JSON body"
    if not isinstance(payload, dict) or payload.get("service") != GATEWAY_SERVICE:
        return False, f"{url} answered, but it is not the Parley gateway"
    if payload.get("status") != "ok":
        return False, f"{url} reported status {payload.get('status')!r}"
    return True, f"{url} ok"


def calendar_date(value: str | None) -> str | None:
    """The pinned date to send: --calendar-date, else PARLEY_CALENDAR_DATE, else the
    default. "today" sends none, so the gateway uses the real date."""
    chosen = value or config_value("PARLEY_CALENDAR_DATE") or DEFAULT_CALENDAR_DATE
    if chosen == "today":
        return None
    if CALENDAR_DATE.fullmatch(chosen) is None:
        raise ValueError("--calendar-date must be YYYY-MM-DD or today")
    try:
        datetime.date.fromisoformat(chosen)
    except ValueError:
        raise ValueError("--calendar-date must be a real date") from None
    return chosen


def check_bench_gateway(port: int, pinned: str | None, timeout: float = 3.0) -> str | None:
    """A pinned date needs a gateway started with PARLEY_BENCH=true; say so up front."""
    if pinned is None:
        return None
    url = f"http://localhost:{port}/readyz"
    try:
        with urllib.request.urlopen(url, timeout=timeout) as resp:
            payload = json.loads(resp.read().decode("utf-8", errors="replace"))
    except (urllib.error.URLError, TimeoutError, OSError, json.JSONDecodeError) as err:
        raise ValueError(f"{url} is not ready: {getattr(err, 'reason', err)}") from None
    if not isinstance(payload, dict) or payload.get("bench") is not True:
        raise ValueError(
            f"The gateway on port {port} was not started with PARLEY_BENCH=true, so it "
            f"refuses the pinned calendar date {pinned}. Restart it with PARLEY_BENCH=true, "
            "or pass --calendar-date today to use the real date."
        )

    # The gateway owns the clock, including overrides in its environment.
    local_start = payload.get("calendar_time")
    if local_start is None:
        return None
    if (
        not isinstance(local_start, str)
        or re.fullmatch(r"(?:[01]\d|2[0-3]):[0-5]\d", local_start) is None
    ):
        raise ValueError(f"{url} returned an invalid bench calendar time")
    return local_start


def config_value(name: str, default: str = "") -> str:
    if name in os.environ:
        return os.environ[name]
    file = ROOT / ".env"
    if file.is_file():
        for line in reversed(file.read_text(encoding="utf-8").splitlines()):
            key, _, value = line.strip().removeprefix("export ").partition("=")
            if key.strip() == name:
                words = shlex.split(value, comments=True)
                return words[0] if words else default
    return default


async def simulate(args: argparse.Namespace, argv: list[str]) -> int:
    cap = args.max_calls if args.max_calls is not None else 20
    if not 1 <= cap <= 40:
        raise ValueError("--max-calls must be between 1 and 40")
    if args.mode == "real" and args.max_calls is None:
        raise ValueError("Real mode requires an explicit --max-calls")
    if RUN_ID.fullmatch(args.run_id) is None:
        raise ValueError("--run-id must use letters, digits, underscores, or hyphens")
    source = load_scenarios()
    selected = list(source) if args.scenarios == "all" else args.scenarios.split(",")
    if len(set(selected)) != len(selected) or any(sid not in source for sid in selected):
        raise ValueError("--scenarios must be all or comma-separated unique scenario IDs")
    selected = selected[:cap]
    if not selected:
        raise ValueError("No scenarios selected")
    cases = [source[sid] for sid in selected]
    secret = config_value("TWILIO_STREAM_TOKEN_SECRET")
    if len(secret) < 32:
        raise ValueError("Set TWILIO_STREAM_TOKEN_SECRET to the gateway's stream secret")
    try:
        port = int(config_value("GATEWAY_PORT", "8788"))
    except ValueError:
        raise ValueError("GATEWAY_PORT must be a valid TCP port") from None
    if not 1 <= port <= 65535:
        raise ValueError("GATEWAY_PORT must be a valid TCP port")
    pinned = calendar_date(args.calendar_date)
    pinned_time = check_bench_gateway(port, pinned)
    destination = ROOT / "results" / f"m4-sim-{args.run_id}.json"
    if destination.exists():
        raise ValueError(f"{destination.name} already exists; choose a new --run-id")
    audio = load_caller_audio(cases)
    commit = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=ROOT, text=True).strip()
    recorded = list(argv)
    if pinned is not None and args.calendar_date is None:
        recorded += ["--calendar-date", pinned]
    command = shlex.join(["uv", "run", "parley-sim", *recorded])
    if port != 8788:
        command = f"GATEWAY_PORT={port} {command}"
    document = {
        "schema": "parley.m4.sim.v1",
        "run_id": args.run_id,
        "mode": args.mode,
        "git_sha": commit,
        "command": command,
        "calendar_date": pinned,
        "calendar_time": pinned_time,
        "scenario_ids": selected,
        "calls": [],
    }
    print(
        f"parley-sim run {args.run_id}: {len(cases)} scenarios, mode {args.mode}, "
        f"calendar date {pinned or 'today (not pinned)'}",
        flush=True,
    )
    for scenario in cases:
        sid = scenario["id"]
        result = await run_call(
            f"ws://localhost:{port}/twilio/media",
            secret,
            args.mode,
            scenario,
            audio[sid],
            calendar_date=pinned,
        )
        document["calls"].append(result)
        print(f"{sid}  {result['error'] or 'media complete'}", flush=True)
    destination.parent.mkdir(parents=True, exist_ok=True)
    with destination.open("x", encoding="utf-8") as stream:
        json.dump(document, stream, indent=2)
        stream.write("\n")
    print(f"Wrote {destination.relative_to(ROOT)}")
    return int(any(call["error"] for call in document["calls"]))


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(prog="parley-sim", description=__doc__)
    parser.add_argument("--version", action="version", version=f"parley-sim {__version__}")
    sub = parser.add_subparsers(dest="command")
    sub.add_parser("health", help="Check that the gateway /healthz answers 200.")
    run = sub.add_parser("run", help="Replay the committed caller fixtures against the gateway.")
    run.add_argument("--mode", choices=["fake", "real"], default="fake")
    run.add_argument("--scenarios", default="all")
    run.add_argument("--max-calls", type=int)
    run.add_argument("--run-id", required=True)
    run.add_argument(
        "--calendar-date",
        help=f"Pinned date the agent sees, YYYY-MM-DD, or today (default {DEFAULT_CALENDAR_DATE}).",
    )
    return parser


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    argv = sys.argv[1:] if argv is None else argv
    args = parser.parse_args(argv)
    if args.command == "health":
        ok, detail = check_health(gateway_url())
        print(detail, file=sys.stdout if ok else sys.stderr)
        return 0 if ok else 1
    if args.command == "run":
        try:
            return asyncio.run(simulate(args, argv))
        except (OSError, ValueError) as exc:
            print(str(exc), file=sys.stderr)
            return 1
    parser.print_help()
    return 2


if __name__ == "__main__":
    sys.exit(main())

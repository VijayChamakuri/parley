"""parley-sim command line interface."""

from __future__ import annotations

import argparse
import json
import os
import sys
import urllib.error
import urllib.request

from parley_sim import __version__

DEFAULT_GATEWAY_URL = "http://localhost:8788"
GATEWAY_SERVICE = "parley-gateway"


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


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(prog="parley-sim", description=__doc__)
    parser.add_argument("--version", action="version", version=f"parley-sim {__version__}")
    sub = parser.add_subparsers(dest="command")
    sub.add_parser("health", help="Check that the gateway /healthz answers 200.")
    return parser


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    if args.command == "health":
        ok, detail = check_health(gateway_url())
        print(detail, file=sys.stdout if ok else sys.stderr)
        return 0 if ok else 1
    parser.print_help()
    return 2


if __name__ == "__main__":
    sys.exit(main())

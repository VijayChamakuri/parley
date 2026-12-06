"""The Parley gateway Stream Parameter token."""

import base64
import hashlib
import hmac
import json
import time


def stream_token(
    call_sid: str, caller_phone: str | None, secret: str, now: int | None = None
) -> str:
    expiry = (time.time_ns() // 1_000_000 if now is None else now) + 60_000
    message = json.dumps([call_sid, caller_phone, expiry], separators=(",", ":")).encode()
    digest = hmac.new(secret.encode(), message, hashlib.sha256).digest()
    return f"{expiry}.{base64.urlsafe_b64encode(digest).decode().rstrip('=')}"

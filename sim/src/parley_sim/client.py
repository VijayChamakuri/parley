"""A loopback client for the bidirectional Twilio Media Streams protocol."""

from __future__ import annotations

import asyncio
import base64
import json
import re
import secrets
from collections.abc import Awaitable, Callable
from dataclasses import asdict, dataclass, field
from typing import Any

from websockets.asyncio.client import ClientConnection, connect
from websockets.exceptions import WebSocketException

from parley_sim.audio import FRAME_BYTES, FRAME_MS, SILENCE
from parley_sim.token import stream_token

CALL_TIMEOUT = 85
CALLER_PHONE = "+13175550100"
NOTICE_MARK = "turn-0-notice"
GREETING_MARK = "turn-0-greeting"
REPLY_MARK = re.compile(r"turn-\d+-reply\Z")


@dataclass
class Mark:
    name: str
    received_ms: int
    due: float
    frame_count: int
    acknowledged_ms: int | None = None
    cleared: bool = False


@dataclass
class Clear:
    at_ms: int
    frame_count: int


@dataclass
class Playback:
    clock: Callable[[], float]
    started: float
    frame_times: list[float] = field(default_factory=list)
    marks: list[Mark] = field(default_factory=list)
    clears: list[Clear] = field(default_factory=list)
    end: float = 0

    def ms(self, stamp: float | None = None) -> int:
        return round(((self.clock() if stamp is None else stamp) - self.started) * 1000)

    def receive(self, message: dict[str, Any]) -> None:
        now = self.clock()
        event = message.get("event")
        if event == "media":
            payload = base64.b64decode(message["media"]["payload"], validate=True)
            if len(payload) != FRAME_BYTES:
                raise ValueError("Gateway sent invalid media frame size")
            self.frame_times.append(now)
            self.end = max(now, self.end) + FRAME_MS / 1000
        elif event == "mark":
            self.marks.append(
                Mark(
                    message["mark"]["name"], self.ms(now), max(now, self.end), len(self.frame_times)
                )
            )
        elif event == "clear":
            self.clears.append(Clear(self.ms(now), len(self.frame_times)))
            self.end = now
            for mark in self.marks:
                if mark.acknowledged_ms is None:
                    mark.cleared = True
                    mark.due = now
        else:
            raise ValueError("Gateway sent an unknown media protocol event")

    def due_marks(self) -> list[str]:
        now = self.clock()
        due = []
        for mark in self.marks:
            if mark.acknowledged_ms is None and mark.due <= now:
                mark.acknowledged_ms = self.ms(now)
                due.append(mark.name)
        return due

    def played(self, predicate: Callable[[str], bool], after: int = 0) -> bool:
        return any(
            predicate(mark.name) and mark.acknowledged_ms is not None and not mark.cleared
            for mark in self.marks[after:]
        )

    def export(self) -> dict[str, Any]:
        return {
            "outbound_frame_ms": [self.ms(at) for at in self.frame_times],
            "marks": [
                {
                    "name": mark.name,
                    "received_ms": mark.received_ms,
                    "acknowledged_ms": mark.acknowledged_ms,
                    "cleared": mark.cleared,
                }
                for mark in self.marks
            ],
            "clears": [asdict(clear) for clear in self.clears],
        }


class FramePacer:
    def __init__(
        self, clock: Callable[[], float], sleep: Callable[[float], Awaitable[None]]
    ) -> None:
        self.clock = clock
        self.sleep = sleep
        self.next_frame = clock()

    async def wait(self) -> None:
        if (delay := self.next_frame - self.clock()) > 0:
            await self.sleep(delay)
        # If the event loop stalls, resume at real-time speed without a burst.
        self.next_frame = max(self.next_frame, self.clock()) + FRAME_MS / 1000


class MediaCall:
    def __init__(self, socket: ClientConnection, playback: Playback, stream_sid: str) -> None:
        self.socket = socket
        self.playback = playback
        self.stream_sid = stream_sid
        self.pacer = FramePacer(playback.clock, asyncio.sleep)
        self.sequence = 0
        self.chunk = 0

    async def send(self, event: str, **body: Any) -> None:
        if event != "connected":
            self.sequence += 1
            body.update(streamSid=self.stream_sid, sequenceNumber=str(self.sequence))
        await self.socket.send(json.dumps({"event": event, **body}, separators=(",", ":")))

    async def receive(self) -> None:
        async for raw in self.socket:
            message = json.loads(raw)
            if not isinstance(message, dict) or message.get("streamSid") != self.stream_sid:
                raise ValueError("Gateway sent an invalid stream SID")
            self.playback.receive(message)

    async def frame(self, samples: bytes = SILENCE) -> int:
        await self.pacer.wait()
        for name in self.playback.due_marks():
            await self.send("mark", mark={"name": name})
        self.chunk += 1
        sent_at = self.playback.ms()
        await self.send(
            "media",
            media={
                "track": "inbound",
                "chunk": str(self.chunk),
                "timestamp": str((self.chunk - 1) * FRAME_MS),
                "payload": base64.b64encode(samples).decode(),
            },
        )
        return sent_at

    async def wait_while_silent(self, done: Callable[[], bool]) -> None:
        while not done():
            await self.frame()

    async def speak(
        self, scenario: dict[str, Any], lines: list[list[bytes]], records: list[dict[str, Any]]
    ) -> None:
        playback = self.playback
        frames_after = 0
        marks_after = 0
        for i, (turn, line) in enumerate(zip(scenario["caller_turns"], lines, strict=True)):
            barge = turn.get("barge_in_after_ms")
            pause = turn.get("pause_before_ms", 0)
            playback_start = None
            if i == 0 and barge is not None:
                await self.wait_while_silent(lambda: playback.played(lambda n: n == NOTICE_MARK))
                frames_after = next(
                    mark.frame_count for mark in playback.marks if mark.name == NOTICE_MARK
                )
            elif i == 0 and not turn.get("hang_up_after"):
                await self.wait_while_silent(lambda: playback.played(lambda n: n == GREETING_MARK))
            elif i > 0 and barge is None:
                await self.wait_while_silent(
                    lambda minimum=marks_after: playback.played(
                        lambda n: REPLY_MARK.fullmatch(n) is not None, minimum
                    )
                )

            if barge is not None:
                await self.wait_while_silent(
                    lambda minimum=frames_after: len(playback.frame_times) > minimum
                )
                playback_start = playback.frame_times[frames_after]
                start_at = playback_start + barge / 1000
            else:
                start_at = playback.clock() + pause / 1000
            # Choose the first frame boundary at or after the requested start.
            await self.wait_while_silent(lambda target=start_at: self.pacer.next_frame >= target)
            frames_after = len(playback.frame_times)
            marks_after = len(playback.marks)
            clear_checkpoint = len(playback.clears)
            record: dict[str, Any] = {"turn": i + 1, "started_ms": playback.ms(), "ended_ms": None}
            if playback_start is not None:
                record["agent_playback_start_ms"] = playback.ms(playback_start)
                record["requested_barge_in_after_ms"] = barge
            records.append(record)
            for idx, samples in enumerate(line):
                sent = await self.frame(samples)
                if idx == 0:
                    record["started_ms"] = sent
                record["ended_ms"] = sent
            if turn.get("hang_up_after"):
                return
            if barge is not None:
                async with asyncio.timeout(6):
                    await self.wait_while_silent(
                        lambda minimum=clear_checkpoint: len(playback.clears) > minimum
                    )
                # Frames from the canceled reply cannot anchor a double barge-in.
                frames_after = playback.clears[clear_checkpoint].frame_count
        await self.wait_while_silent(
            lambda: playback.played(lambda n: REPLY_MARK.fullmatch(n) is not None, marks_after)
        )


async def run_call(
    url: str,
    secret: str,
    mode: str,
    scenario: dict[str, Any],
    lines: list[list[bytes]],
    calendar_date: str | None = None,
) -> dict[str, Any]:
    loop = asyncio.get_running_loop()
    playback = Playback(loop.time, loop.time())
    call_sid = "CA" + secrets.token_hex(16)
    stream_sid = "MZ" + secrets.token_hex(16)
    account_sid = "AC" + secrets.token_hex(16)
    records: list[dict[str, Any]] = []
    error = None
    params = {
        "callSid": call_sid,
        "callerPhone": CALLER_PHONE,
        "token": stream_token(call_sid, CALLER_PHONE, secret),
        "simMode": mode,
    }
    if mode == "fake":
        params["scenario"] = scenario["id"]
    if scenario["category"] == "slot_taken":
        params["fixture"] = "slot_taken"
    if calendar_date is not None:
        params["calendarDate"] = calendar_date

    async def exchange(media: MediaCall) -> None:
        await media.send("connected", protocol="Call", version="1.0.0")
        await media.send(
            "start",
            start={
                "accountSid": account_sid,
                "callSid": call_sid,
                "streamSid": stream_sid,
                "tracks": ["inbound"],
                "customParameters": params,
                "mediaFormat": {"encoding": "audio/x-mulaw", "sampleRate": 8000, "channels": 1},
            },
        )
        await media.speak(scenario, lines, records)
        await media.send("stop", stop={"accountSid": account_sid, "callSid": call_sid})
        # Give the gateway a chance to finish the normal stop handshake.
        await media.socket.wait_closed()

    try:
        async with (
            asyncio.timeout(CALL_TIMEOUT),
            connect(url, open_timeout=5, close_timeout=2, proxy=None) as socket,
        ):
            media = MediaCall(socket, playback, stream_sid)
            receiving = asyncio.create_task(media.receive())
            sending = asyncio.create_task(exchange(media))
            try:
                done, _ = await asyncio.wait(
                    (receiving, sending), return_when=asyncio.FIRST_EXCEPTION
                )
                for task in done:
                    await task
            finally:
                for task in (receiving, sending):
                    task.cancel()
                await asyncio.gather(receiving, sending, return_exceptions=True)
    except TimeoutError:
        error = "timed out waiting for audio, playback, or stop"
    except (WebSocketException, OSError, ValueError, KeyError) as exc:
        # Provider response bodies and token-bearing custom parameters stay out of results.
        error = f"media session failed ({type(exc).__name__})"

    return {
        "scenario_id": scenario["id"],
        "call_sid": call_sid,
        **playback.export(),
        "caller_turns": records,
        "elapsed_ms": playback.ms(),
        "error": error,
    }

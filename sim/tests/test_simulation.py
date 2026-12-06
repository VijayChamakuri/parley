import asyncio
import base64
import json
import math
import random
from typing import cast

import pytest
from websockets.asyncio.client import ClientConnection

from parley_sim.audio import (
    FRAME_BYTES,
    RATE,
    SILENCE,
    SILENT_RMS,
    babble_voice_files,
    insert_pause,
    load_caller_audio,
    read_clip,
    trim_clip,
)
from parley_sim.client import GREETING_MARK, FramePacer, MediaCall, Playback
from parley_sim.mulaw import decode_sample, encode_sample
from parley_sim.noise import background, mix_with_noise, rms
from parley_sim.scenarios import AUDIO_DIR, SCENARIOS_DIR, load_scenarios, validate
from parley_sim.token import stream_token


@pytest.mark.parametrize(
    "byte,value", [(255, 0), (128, 32124), (0, -32124), (206, 988), (78, -988)]
)
def test_mulaw_vectors_match_typescript(byte, value):
    assert decode_sample(byte) == value
    assert encode_sample(value) == byte


def test_stream_token_matches_typescript():
    token = stream_token("CA" + "0" * 32, "+13175550100", "unit-test-vector", 1700000000000)
    assert token == "1700000060000.wnm2S-v9jONYbgrJueItKd89uidwFt9Rr-xdtecfUTc"


def test_loads_all_scenarios_and_audio():
    scenarios = load_scenarios()
    assert len(scenarios) == 20
    assert len({s["voice"] for s in scenarios.values()}) >= 3
    frames = load_caller_audio(list(scenarios.values()))
    assert all(
        len(sample) == FRAME_BYTES for lines in frames.values() for line in lines for sample in line
    )
    schema = json.loads((SCENARIOS_DIR / "schema.json").read_text())
    invalid = dict(scenarios["01-haircut-specific"], noise={"type": "traffic", "snr_db": 20})
    with pytest.raises(ValueError, match=r"noise.type"):
        validate(invalid, schema)
    invalid = dict(
        scenarios["01-haircut-specific"], caller_turns=[{"text": "hi", "pause_mid_ms": True}]
    )
    with pytest.raises(ValueError, match="expected integer"):
        validate(invalid, schema)


@pytest.mark.parametrize("kind,target", [("white", 20), ("pink", 10), ("babble", 10)])
def test_noise_rms_matches_requested_snr(kind, target):
    speech = [round(2500 * math.sin(i / 8)) for i in range(4000)]
    voices = [speech[:137], speech[:309], speech[5:51]]
    noise = background(kind, len(speech), random.Random(20), voices)
    mixed, _ = mix_with_noise(speech, noise, target)
    residual = [m - s for m, s in zip(mixed, speech, strict=True)]
    assert 20 * math.log10(rms(speech) / rms(residual)) == pytest.approx(target, abs=0.5)


class Clock:
    value = 0.0

    def now(self):
        return self.value

    async def sleep(self, delay):
        self.value += delay


def test_frame_pacing_recovers_from_stalls_without_bursts():
    async def check():
        clock = Clock()
        pacer = FramePacer(clock.now, clock.sleep)
        times = []
        for _ in range(3):
            await pacer.wait()
            times.append(clock.now())
        clock.value += 0.8
        await pacer.wait()
        times.append(clock.now())
        await pacer.wait()
        times.append(clock.now())
        assert times == pytest.approx([0, 0.02, 0.04, 0.84, 0.86])

    asyncio.run(check())


def test_fake_socket_anchors_double_barge_in_to_each_new_response():
    async def check():
        clock = Clock()
        playback = Playback(clock.now, clock.now())
        playback.receive({"event": "mark", "mark": {"name": GREETING_MARK}})
        assert playback.due_marks() == [GREETING_MARK]
        spoken = b"\xce" * FRAME_BYTES
        audio_event = {"event": "media", "media": {"payload": base64.b64encode(spoken).decode()}}

        class FakeSocket:
            caller_turns = 0

            async def send(self, data):
                msg = json.loads(data)
                if msg["event"] != "media" or base64.b64decode(msg["media"]["payload"]) == SILENCE:
                    return
                self.caller_turns += 1
                if self.caller_turns > 1:
                    playback.receive({"event": "clear"})
                playback.receive(audio_event)
                playback.receive(
                    {"event": "mark", "mark": {"name": f"turn-{self.caller_turns}-reply"}}
                )

        socket = FakeSocket()
        call = MediaCall(cast(ClientConnection, socket), playback, "stream")
        call.pacer = FramePacer(clock.now, clock.sleep)
        records = []
        await call.speak(
            {"caller_turns": [{}, {"barge_in_after_ms": 60}, {"barge_in_after_ms": 100}]},
            [[spoken], [spoken], [spoken]],
            records,
        )
        assert len(playback.clears) == 2
        assert records[1]["started_ms"] - records[1]["agent_playback_start_ms"] == 60
        assert records[2]["started_ms"] - records[2]["agent_playback_start_ms"] == 100
        assert records[2]["agent_playback_start_ms"] > records[1]["agent_playback_start_ms"]
        assert playback.played(lambda name: name == "turn-3-reply")

    asyncio.run(check())


def _split_point(original: list[int], paused: list[int], ms: int) -> int:
    gap = RATE * ms // 1000
    for i in range(len(original) + 1):
        if paused[:i] == original[:i] and paused[i + gap :] == original[i:]:
            return i
    raise AssertionError("pause not found")


def test_mid_pause_splits_inside_silence():
    # Regression (ADR 0008): the old rule split 15-pause-time inside "Fri-day".
    paused = [
        (sid, turn)
        for sid, s in load_scenarios().items()
        for turn in enumerate(s["caller_turns"], start=1)
        if "pause_mid_ms" in turn[1]
    ]
    assert any(sid == "15-pause-time" for sid, _ in paused)
    for sid, (i, turn) in paused:
        clip = trim_clip(read_clip(AUDIO_DIR / f"{sid}-{i}.wav"))
        at = _split_point(clip, insert_pause(clip, turn["pause_mid_ms"]), turn["pause_mid_ms"])
        before, after = clip[at - FRAME_BYTES : at], clip[at : at + FRAME_BYTES]
        assert rms(before) < SILENT_RMS and rms(after) < SILENT_RMS, sid


def test_babble_voices_recite_no_digits():
    # Regression (ADR 0008): a babble voice read "317-555-0101" over the
    # caller's phone number in 19-babble-noise.
    texts = {
        f"{sid}-{i}.wav": turn["text"]
        for sid, s in load_scenarios().items()
        for i, turn in enumerate(s["caller_turns"], start=1)
    }
    for sid, s in load_scenarios().items():
        if s["noise"]["type"] != "babble":
            continue
        files = babble_voice_files(sid)
        assert len(files) >= 2
        for file in files:
            assert not file.name.startswith(f"{sid}-")
            assert not any(c.isdigit() for c in texts[file.name]), file.name

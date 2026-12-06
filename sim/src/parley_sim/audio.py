"""Read committed 8 kHz mono WAV clips and package them as media payloads."""

from __future__ import annotations

import random
import struct
import wave
from pathlib import Path
from typing import Any

from parley_sim.mulaw import encode_sample
from parley_sim.noise import background, mix_with_noise, rms
from parley_sim.scenarios import AUDIO_DIR, load_scenarios

RATE = 8000
FRAME_MS = 20
FRAME_BYTES = RATE * FRAME_MS // 1000
SILENCE = b"\xff" * FRAME_BYTES
SILENT_RMS = 100


def read_clip(path: Path) -> list[int]:
    with wave.open(str(path), "rb") as wav:
        length = wav.getnframes()
        if (wav.getnchannels(), wav.getsampwidth(), wav.getframerate()) != (
            1,
            2,
            RATE,
        ) or not length:
            raise ValueError(f"{path.name}: expected nonempty mono PCM16 WAV at 8 kHz")
        return list(struct.unpack(f"<{length}h", wav.readframes(length)))


def trim_clip(samples: list[int]) -> list[int]:
    loud = [
        i for i in range(0, len(samples), FRAME_BYTES) if rms(samples[i : i + FRAME_BYTES]) >= 250
    ]
    if not loud:
        raise ValueError("Caller clip has no audible speech")
    # One frame of leading context, no added trailing silence. An early hangup
    # can then close before either ASR finalizes.
    return samples[max(0, loud[0] - FRAME_BYTES) : loud[-1] + FRAME_BYTES]


def insert_pause(samples: list[int], ms: int) -> list[int]:
    # Split inside the longest run of silent frames in the middle half, nearest
    # the center on a tie, so no word is cut. The quietest frame alone can be a
    # stop consonant inside a word (ADR 0008: "Fri|day" in 15-pause-time).
    lo = len(samples) // 4 // FRAME_BYTES * FRAME_BYTES
    hi = len(samples) * 3 // 4
    runs: list[tuple[int, int]] = []
    start = None
    for i in range(lo, hi, FRAME_BYTES):
        if rms(samples[i : i + FRAME_BYTES]) < SILENT_RMS:
            start = i if start is None else start
        elif start is not None:
            runs.append((start, i))
            start = None
    if start is not None:
        runs.append((start, hi))
    if runs:
        mid = len(samples) // 2
        a, b = max(runs, key=lambda r: (r[1] - r[0], -abs((r[0] + r[1]) // 2 - mid)))
        pivot = a + (b - a) // FRAME_BYTES // 2 * FRAME_BYTES
    else:
        # No silence at all: fall back to the quietest frame near the middle.
        candidates = range(len(samples) * 2 // 5, len(samples) * 3 // 5, FRAME_BYTES)
        pivot = min(
            candidates, key=lambda i: rms(samples[i : i + FRAME_BYTES]), default=len(samples) // 2
        )
    return samples[:pivot] + [0] * (RATE * ms // 1000) + samples[pivot:]


def media_frames(samples: list[int]) -> list[bytes]:
    audio = bytes(map(encode_sample, samples))
    return [
        audio[i : i + FRAME_BYTES].ljust(FRAME_BYTES, b"\xff")
        for i in range(0, len(audio), FRAME_BYTES)
    ]


def babble_voice_files(scenario_id: str, directory: Path = AUDIO_DIR) -> list[Path]:
    """Other callers' request lines for a babble background.

    Lines with digits (phone numbers) are left out: a background voice reading
    a phone number over the caller's own is not chatter (ADR 0008).
    """
    spoken = {
        f"{sid}-{i}.wav": turn["text"]
        for sid, scenario in load_scenarios().items()
        for i, turn in enumerate(scenario["caller_turns"], start=1)
    }
    files = sorted(directory.glob("*.wav"))
    return [
        p
        for p in files
        if not p.name.startswith(f"{scenario_id}-")
        and not any(c.isdigit() for c in spoken.get(p.name, "0"))
    ][:3]


def load_caller_audio(
    scenarios: list[dict[str, Any]], directory: Path = AUDIO_DIR
) -> dict[str, list[list[bytes]]]:
    """Preflight the fixtures and prepare all media before connecting to the gateway."""
    clips = {
        scenario["id"]: [
            trim_clip(read_clip(directory / f"{scenario['id']}-{i}.wav"))
            for i, _ in enumerate(scenario["caller_turns"], start=1)
        ]
        for scenario in scenarios
    }
    result = {}
    for scenario in scenarios:
        sid = scenario["id"]
        kind = scenario["noise"]["type"]
        voices = []
        if kind == "babble":
            voices = [trim_clip(read_clip(file)) for file in babble_voice_files(sid, directory)]
        rng = random.Random(sid)
        turns = []
        for samples, turn in zip(clips[sid], scenario["caller_turns"], strict=True):
            if "pause_mid_ms" in turn:
                samples = insert_pause(samples, turn["pause_mid_ms"])
            if kind != "none":
                noise = background(kind, len(samples), rng, voices)
                samples, _ = mix_with_noise(samples, noise, scenario["noise"]["snr_db"])
            turns.append(media_frames(samples))
        result[sid] = turns
    return result

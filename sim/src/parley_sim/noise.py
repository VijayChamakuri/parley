"""Deterministic synthetic backgrounds mixed to a target RMS ratio."""

from __future__ import annotations

import math
import random
from collections.abc import Sequence


def rms(samples: Sequence[float]) -> float:
    return (
        math.sqrt(math.fsum(sample * sample for sample in samples) / len(samples)) if samples else 0
    )


def background(
    kind: str, length: int, rng: random.Random, voices: Sequence[Sequence[int]] = ()
) -> list[float]:
    if kind == "white":
        return [rng.uniform(-1, 1) for _ in range(length)]
    if kind == "pink":
        # Sum sample-and-hold bands with octave-spaced refresh intervals.
        bands = [rng.uniform(-1, 1) for _ in range(12)]
        samples = []
        for i in range(length):
            for band, _sample in enumerate(bands):
                if i % (1 << band) == 0:
                    bands[band] = rng.uniform(-1, 1)
            samples.append(sum(bands) + rng.uniform(-1, 1))
        return samples
    if kind == "babble":
        if len(voices) < 2 or not all(voices):
            raise ValueError("Babble requires at least two other caller clips")
        offsets = [rng.randrange(len(voice)) for voice in voices]
        return [
            sum(
                voice[(i + offset) % len(voice)]
                for voice, offset in zip(voices, offsets, strict=True)
            )
            for i in range(length)
        ]
    raise ValueError("Unknown noise kind")


def mix_with_noise(
    speech: Sequence[int], noise: Sequence[float], snr_db: float
) -> tuple[list[int], list[float]]:
    """Return PCM and the scaled noise track, useful for checking the realized SNR."""
    if len(speech) != len(noise) or not speech:
        raise ValueError("Speech and background lengths must match")
    dc = math.fsum(noise) / len(noise)
    centered = [x - dc for x in noise]
    noise_rms = rms(centered)
    if noise_rms == 0:
        raise ValueError("Background must have nonzero RMS")
    gain = rms(speech) / (noise_rms * 10 ** (snr_db / 20))
    track = [gain * n for n in centered]
    combined = [s + n for s, n in zip(speech, track, strict=True)]
    limiter = 32767 / max(32767, max(map(abs, combined)))
    return [round(v * limiter) for v in combined], [v * limiter for v in track]

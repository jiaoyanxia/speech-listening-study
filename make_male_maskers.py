#!/usr/bin/env python3
"""Create the BDL male competing-speech masker and its matched SSN.

Usage:
    python make_male_maskers.py /path/to/cmu_us_bdl_arctic/wav

Only arctic_a0401.wav through arctic_a0500.wav are used, keeping every
practice and formal target sentence out of the masker.
"""

from __future__ import annotations

import argparse
from pathlib import Path

import numpy as np
import soundfile as sf
from scipy.signal import resample_poly


SAMPLE_RATE = 48_000
DURATION_SECONDS = 120
TARGET_RMS_DBFS = -26.0
MAX_PAUSE_SECONDS = 0.3
BETWEEN_UTTERANCE_SILENCE_SECONDS = 0.08
SEED = 20261129


def to_mono_48k(path: Path) -> np.ndarray:
    audio, sample_rate = sf.read(path, always_2d=True, dtype="float64")
    audio = np.mean(audio, axis=1)
    if sample_rate != SAMPLE_RATE:
        divisor = np.gcd(sample_rate, SAMPLE_RATE)
        audio = resample_poly(audio, SAMPLE_RATE // divisor, sample_rate // divisor)
    return audio


def trim_edges(audio: np.ndarray) -> np.ndarray:
    peak = float(np.max(np.abs(audio))) if audio.size else 0.0
    threshold = max(peak * 0.01, 1e-5)
    active = np.flatnonzero(np.abs(audio) >= threshold)
    if not active.size:
        return np.empty(0, dtype=np.float64)
    padding = int(0.02 * SAMPLE_RATE)
    start = max(0, int(active[0]) - padding)
    end = min(audio.size, int(active[-1]) + padding + 1)
    return audio[start:end]


def compress_long_pauses(audio: np.ndarray) -> np.ndarray:
    if not audio.size:
        return audio
    peak = float(np.max(np.abs(audio)))
    threshold = max(peak * 0.01, 1e-5)
    silent = np.abs(audio) < threshold
    changes = np.diff(np.r_[False, silent, False].astype(np.int8))
    starts = np.flatnonzero(changes == 1)
    ends = np.flatnonzero(changes == -1)
    maximum = int(MAX_PAUSE_SECONDS * SAMPLE_RATE)
    pieces: list[np.ndarray] = []
    cursor = 0
    for start, end in zip(starts, ends):
        if end - start > maximum:
            pieces.append(audio[cursor:start])
            pieces.append(audio[start : start + maximum])
            cursor = end
    pieces.append(audio[cursor:])
    return np.concatenate(pieces)


def set_rms(audio: np.ndarray, dbfs: float) -> np.ndarray:
    current = float(np.sqrt(np.mean(np.square(audio))))
    if current <= 0:
        raise ValueError("Cannot normalize silent audio")
    target = 10.0 ** (dbfs / 20.0)
    return audio * (target / current)


def make_stationary_ssn(reference: np.ndarray, rng: np.random.Generator) -> np.ndarray:
    spectrum = np.fft.rfft(reference)
    phase = rng.uniform(0.0, 2.0 * np.pi, spectrum.size)
    phase[0] = 0.0
    if reference.size % 2 == 0:
        phase[-1] = 0.0
    shaped = np.fft.irfft(np.abs(spectrum) * np.exp(1j * phase), n=reference.size)
    return shaped


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("wav_directory", type=Path)
    parser.add_argument("--output", type=Path, default=Path.cwd())
    args = parser.parse_args()

    selected = [args.wav_directory / f"arctic_a{index:04d}.wav" for index in range(401, 501)]
    missing = [str(path) for path in selected if not path.is_file()]
    if missing:
        raise FileNotFoundError(f"Missing {len(missing)} expected BDL files; first missing: {missing[0]}")

    rng = np.random.default_rng(SEED)
    rng.shuffle(selected)
    gap = np.zeros(int(BETWEEN_UTTERANCE_SILENCE_SECONDS * SAMPLE_RATE))
    parts: list[np.ndarray] = []
    total = 0
    required = DURATION_SECONDS * SAMPLE_RATE
    for path in selected:
        utterance = compress_long_pauses(trim_edges(to_mono_48k(path)))
        if not utterance.size:
            continue
        parts.extend((utterance, gap))
        total += utterance.size + gap.size
        if total >= required:
            break

    if total < required:
        raise RuntimeError("The selected BDL utterances did not reach 120 seconds")

    competing = np.concatenate(parts)[:required]
    competing = set_rms(competing, TARGET_RMS_DBFS)
    ssn = set_rms(make_stationary_ssn(competing, rng), TARGET_RMS_DBFS)

    args.output.mkdir(parents=True, exist_ok=True)
    competing_path = args.output / "MaleCompetingSpeech.wav"
    ssn_path = args.output / "MaleSSN.wav"
    sf.write(competing_path, competing, SAMPLE_RATE, subtype="PCM_16")
    sf.write(ssn_path, ssn, SAMPLE_RATE, subtype="PCM_16")
    print(f"Created {competing_path} (120 s, mono, 48 kHz, -26 dBFS RMS)")
    print(f"Created {ssn_path} (120 s, mono, 48 kHz, -26 dBFS RMS)")


if __name__ == "__main__":
    main()

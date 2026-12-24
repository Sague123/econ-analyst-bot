"""Поправки на перекрытие: эффективный размер выборки и блочный бутстрап."""

from __future__ import annotations

import hashlib
import math
import random
import statistics
from collections.abc import Sequence
from dataclasses import dataclass
from datetime import datetime, timedelta
from itertools import accumulate, pairwise


def seeded(seed: int, *key: str) -> random.Random:
    """Свой генератор на каждую проверку; hash() не годится — он меняется между запусками."""
    digest = hashlib.sha256("|".join((str(seed), *key)).encode("utf-8")).digest()
    return random.Random(int.from_bytes(digest[:8], "big"))


def non_overlapping(times: Sequence[datetime], horizon_days: int) -> int:
    count = 0
    free_from: datetime | None = None
    for moment in times:
        if free_from is None or moment >= free_from:
            count += 1
            free_from = moment + timedelta(days=horizon_days)
    return count


def non_overlapping_windows(windows: Sequence[tuple[datetime, datetime]]) -> int:
    """То же для явных окон (закрытие базы, закрытие исхода): горизонт в сессиях."""
    count = 0
    free_from: datetime | None = None
    for start, end in windows:
        if free_from is None or start >= free_from:
            count += 1
            free_from = end
    return count


def block_length(times: Sequence[datetime], block_days: int) -> int:
    """Длина блока в наблюдениях, покрывающая block_days календарных дней."""
    if len(times) < 2:
        return 1
    spacing = statistics.fmean((b - a).total_seconds() / 86400 for a, b in pairwise(times))
    return max(1, min(len(times), math.ceil(block_days / max(spacing, 1e-9))))


def bootstrap_means(
    values: Sequence[float], length: int, samples: int, rng: random.Random
) -> list[float]:
    """Круговой блочный бутстрап среднего."""
    n = len(values)
    prefix = [0.0, *accumulate([*values, *values])]
    full, rest = divmod(n, length)
    sizes = [length] * full + ([rest] if rest else [])
    means = []
    for _ in range(samples):
        total = 0.0
        for size in sizes:
            start = rng.randrange(n)
            total += prefix[start + size] - prefix[start]
        means.append(total / n)
    return means


@dataclass(frozen=True)
class MeanEstimate:
    mean: float
    ci_low: float
    ci_high: float
    p_value: float  # односторонний, H0: среднее <= 0


def estimate_mean(
    values: Sequence[float],
    times: Sequence[datetime],
    block_days: int,
    samples: int,
    rng: random.Random,
) -> MeanEstimate:
    mean = statistics.fmean(values)
    means = sorted(bootstrap_means(values, block_length(times, block_days), samples, rng))
    exceed = sum(1 for m in means if m - mean >= mean)
    return MeanEstimate(
        mean,
        means[int(0.025 * (samples - 1))],
        means[int(0.975 * (samples - 1))],
        (1 + exceed) / (samples + 1),
    )

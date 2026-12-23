"""СИНТЕТИЧЕСКИЕ ряды для тестов и демонстрации. Это не рыночные данные."""

from __future__ import annotations

import math
import random
from datetime import datetime, timedelta, timezone

from mvlab.contracts import Observation
from mvlab.data import SYNTHETIC_SOURCE

KINDS = ("random_walk", "vol_regimes", "momentum")
START = datetime(2018, 1, 1, tzinfo=timezone.utc)


def generate(
    kind: str,
    days: int,
    seed: int,
    series_id: str = "SYN-A",
    weekdays_only: bool = False,
) -> list[Observation]:
    """random_walk и vol_regimes непредсказуемы по построению; momentum содержит сигнал."""
    if kind not in KINDS:
        raise ValueError(f"kind из {KINDS}")
    rng = random.Random(f"{kind}|{seed}|{series_id}")
    price, drift, sigma = 100.0, 0.0, 0.02
    rows: list[Observation] = []
    for day in range(days):
        date = START + timedelta(days=day)
        if kind == "vol_regimes" and rng.random() < 0.02:
            sigma = 0.045 if sigma == 0.02 else 0.02
        if kind == "momentum":
            drift = 0.97 * drift + rng.gauss(0.0, 0.002)
        price *= math.exp(drift + rng.gauss(0.0, sigma))
        if weekdays_only and date.weekday() >= 5:
            continue
        close = date + timedelta(hours=21) if weekdays_only else date + timedelta(days=1)
        rows.append(Observation(series_id, close, close, price, None, SYNTHETIC_SOURCE))
    return rows

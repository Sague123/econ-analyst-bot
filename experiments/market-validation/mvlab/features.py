"""Ценовые признаки из снимка. Окна считаются в наблюдениях (сессиях), а не в днях."""

from __future__ import annotations

import math
from collections.abc import Sequence

from mvlab.contracts import Observation

FEATURE_NAMES = ("ret_1", "ret_5", "ret_20", "ret_60", "vol_20")
MIN_HISTORY = 61


def price_features(history: Sequence[Observation]) -> list[float] | None:
    if len(history) < MIN_HISTORY:
        return None
    logs = [math.log(o.value) for o in history[-MIN_HISTORY:]]
    daily = [b - a for a, b in zip(logs[-21:-1], logs[-20:], strict=True)]
    mean = sum(daily) / len(daily)
    vol = math.sqrt(sum((r - mean) ** 2 for r in daily) / (len(daily) - 1))
    return [logs[-1] - logs[-1 - k] for k in (1, 5, 20, 60)] + [vol]

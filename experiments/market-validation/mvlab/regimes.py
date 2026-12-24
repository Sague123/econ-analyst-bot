"""Режим рынка по прошлым данным; порог волатильности — медиана обучающей части."""

from __future__ import annotations

import math
import statistics
from collections.abc import Sequence

from mvlab.contracts import Snapshot, TrainingExample
from mvlab.features import price_features

TREND_THRESHOLD = 0.5  # ret_60 в единицах vol_20 * sqrt(60)


def vol_threshold(train: Sequence[TrainingExample]) -> float | None:
    vols = [f[4] for e in train if (f := price_features(e.snapshot.history)) is not None]
    return statistics.median(vols) if vols else None


def label(snapshot: Snapshot, threshold: float | None) -> str:
    features = price_features(snapshot.history)
    if features is None or threshold is None:
        return "unknown"
    ret_60, vol = features[3], features[4]
    strength = ret_60 / (vol * math.sqrt(60)) if vol > 0 else 0.0
    trend = (
        "up" if strength > TREND_THRESHOLD else "down" if strength < -TREND_THRESHOLD else "flat"
    )
    return f"trend_{trend}/vol_{'high' if vol > threshold else 'low'}"

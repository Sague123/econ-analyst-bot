"""Аудит утечек: портим всё, что стало известно после момента t, и повторяем прогнозы до t.

Честный конвейер даёт те же числа. Отличие значит, что в прогноз просочилось будущее
(общий масштаб по всей выборке, ссылка модели на весь набор данных и т. п.)
или что модель недетерминирована. Чтение будущего из собственного файла модели
этот тест увидеть не может — на такой случай есть порог suspicious_skill.
"""

from __future__ import annotations

import math
import random
from collections.abc import Callable, Iterator, Mapping, Sequence
from contextlib import contextmanager
from dataclasses import replace
from datetime import datetime
from typing import Any

from mvlab.config import EvalConfig
from mvlab.contracts import Forecast, PredictorFactory
from mvlab.data import Dataset
from mvlab.engine import forecast_fold
from mvlab.samples import build_samples
from mvlab.splits import Fold, training_set


@contextmanager
def perturbed_future(dataset: Dataset, after: datetime, seed: int) -> Iterator[None]:
    """Меняет значения на месте, чтобы это увидела и модель, хранящая ссылку на набор."""
    rng = random.Random(seed)
    # Свой генератор: цены портятся теми же числами, есть у ряда объём или нет.
    volume_rng = random.Random(f"volume|{seed}")
    originals = {sid: rows[:] for sid, rows in dataset.series.items()}
    try:
        for sid in sorted(dataset.series):
            rows = dataset.series[sid]
            for i, obs in enumerate(rows):
                if obs.available_at > after:
                    value = obs.value * math.exp(rng.gauss(0.0, 0.5))
                    volume = obs.volume
                    if volume is not None:
                        volume = (volume or 1.0) * math.exp(volume_rng.gauss(0.0, 0.5))
                    rows[i] = replace(
                        obs,
                        value=value if obs.value != 0 else rng.gauss(0.0, 1.0),
                        volume=volume,
                    )
        yield
    finally:
        for sid, rows in originals.items():
            dataset.series[sid][:] = rows


def _probes(folds: Sequence[Fold]) -> list[tuple[Fold, int]]:
    """До трёх точек, разнесённых по времени: (фолд, номер последней проверяемой точки)."""
    usable = [f for f in folds if f.train and f.test]
    if not usable:
        return []
    if len(usable) >= 3:
        return [(f, len(f.test) // 2) for f in (usable[0], usable[len(usable) // 2], usable[-1])]
    return [(f, i) for f in usable for i in sorted({len(f.test) // 4, len(f.test) // 2})]


def audit(
    dataset: Dataset,
    instrument: str,
    factories: Mapping[str, PredictorFactory],
    folds: Sequence[Fold],
    config: EvalConfig,
    sampler: Callable[..., Any] = build_samples,
) -> dict[str, Any]:
    failures: list[dict[str, str]] = []
    probes = _probes(folds)
    for number, (fold, last) in enumerate(probes):
        test = fold.test[: last + 1]
        moment = test[-1].snapshot.as_of
        original: dict[str, list[Forecast]] = {}
        for name, factory in factories.items():
            original[name] = forecast_fold(factory, fold, test, config.seed)
            if forecast_fold(factory, fold, test, config.seed) != original[name]:
                failures.append(
                    {"model": name, "check": "determinism", "as_of": moment.isoformat()}
                )
        with perturbed_future(dataset, moment, config.seed + number + 1):
            samples = sampler(dataset, instrument, config).samples
            known = [s for s in samples if s.snapshot.as_of <= moment]
            replay = Fold(
                fold.cutoff,
                training_set(samples, fold.cutoff, config),
                [s for s in known if s.snapshot.as_of >= fold.cutoff],
            )
            for name, factory in factories.items():
                if forecast_fold(factory, replay, replay.test, config.seed) != original[name]:
                    failures.append(
                        {"model": name, "check": "future_invariance", "as_of": moment.isoformat()}
                    )
    return {"passed": not failures, "probes": len(probes), "failures": failures}

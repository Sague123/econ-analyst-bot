"""Общие заготовки тестов. Все данные здесь СИНТЕТИЧЕСКИЕ."""

from __future__ import annotations

import math
import random
from collections.abc import Sequence
from datetime import datetime, timedelta, timezone
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import Any, ClassVar

from mvlab import synthetic
from mvlab.config import EvalConfig
from mvlab.contracts import Forecast, Interval, Observation, Snapshot, TrainingExample
from mvlab.data import Dataset
from mvlab.evaluate import evaluate

T0 = datetime(2020, 1, 1, tzinfo=timezone.utc)


def obs(
    day: float,
    value: float,
    series: str = "SYN-A",
    available: float | None = None,
    revision: int = 0,
) -> Observation:
    at = T0 + timedelta(days=day)
    known = at if available is None else T0 + timedelta(days=available)
    return Observation(series, at, known, value, None, "SYNTHETIC-TEST", revision)


def dataset(kind: str = "random_walk", days: int = 900, seed: int = 1) -> Dataset:
    return Dataset(synthetic.generate(kind, days, seed))


def run(
    data: Dataset,
    config: EvalConfig | None = None,
    extra: dict[str, Any] | None = None,
    final_holdout: bool = True,
    ledger_path: Path | None = None,
) -> dict[str, Any]:
    with TemporaryDirectory() as temp:
        return evaluate(
            data,
            ["SYN-A"],
            config or EvalConfig(),
            extra,
            final_holdout,
            ledger_path or Path(temp) / "ledger.jsonl",
        )


def normal_forecast(point: float) -> Forecast:
    sigma = 0.05
    intervals = tuple(
        Interval(level, point - z * sigma, point + z * sigma)
        for level, z in ((0.5, 0.674), (0.8, 1.282), (0.9, 1.645))
    )
    return Forecast(point, 0.5 * (1 + math.erf(point / (sigma * math.sqrt(2)))), intervals)


class _Plain:
    version = "test"
    params: ClassVar[dict[str, object]] = {}

    def fit(self, train: Sequence[TrainingExample]) -> None:
        pass


class Oracle(_Plain):
    """НАМЕРЕННАЯ утечка: читает цену через горизонт из набора данных."""

    name = "oracle"

    def __init__(self, data: Dataset) -> None:
        self._data = data

    def predict(self, snapshot: Snapshot) -> Forecast:
        end = snapshot.as_of + timedelta(days=7)
        future = [o for o in self._data.series["SYN-A"] if o.observed_at <= end]
        return normal_forecast(math.log(future[-1].value / snapshot.history[-1].value))


class GlobalScaler(_Plain):
    """НАМЕРЕННАЯ утечка: центрирует цену средним по всей выборке, включая будущее."""

    name = "global_scaler"

    def __init__(self, data: Dataset) -> None:
        self._data = data

    def predict(self, snapshot: Snapshot) -> Forecast:
        rows = self._data.series["SYN-A"]
        mean = sum(math.log(o.value) for o in rows) / len(rows)
        return normal_forecast(0.01 * (mean - math.log(snapshot.history[-1].value)))


class Noisy(_Plain):
    """Недетерминированная модель."""

    name = "noisy"
    _rng = random.Random(0)

    def predict(self, snapshot: Snapshot) -> Forecast:
        return normal_forecast(self._rng.gauss(0.0, 0.01))


class Spy(_Plain):
    """Запоминает, на какие даты у неё спрашивали прогноз и чему её учили."""

    name = "spy"

    def __init__(self, asked: list[datetime], taught: list[datetime]) -> None:
        self._asked = asked
        self._taught = taught

    def fit(self, train: Sequence[TrainingExample]) -> None:
        self._taught.extend(e.label_known_at for e in train)

    def predict(self, snapshot: Snapshot) -> Forecast:
        self._asked.append(snapshot.as_of)
        return normal_forecast(0.0)


class Leaky(_Plain):
    """Читает ряд leak из контекста снимка."""

    name = "context_reader"

    def predict(self, snapshot: Snapshot) -> Forecast:
        return normal_forecast(snapshot.context["leak"][-1].value)


class Level(_Plain):
    """Прогноз по уровню цены: чувствителен к масштабу, которым портит конвейер."""

    name = "level"

    def predict(self, snapshot: Snapshot) -> Forecast:
        return normal_forecast(0.01 * (1 - snapshot.history[-1].value))


def median_factory(_seed: int) -> Spy:
    """Для проверки --predictor tests.helpers:median_factory."""
    return Spy([], [])

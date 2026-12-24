"""Базовые модели. Всё, что они «знают», берётся из обучающей части фолда."""

from __future__ import annotations

import math
import statistics
from collections.abc import Mapping, Sequence

from mvlab.contracts import (
    INTERVAL_LEVELS,
    Forecast,
    Interval,
    PredictorFactory,
    Snapshot,
    TrainingExample,
)
from mvlab.features import FEATURE_NAMES, price_features


def quantile(ordered: Sequence[float], q: float) -> float:
    """Квантиль с линейной интерполяцией по отсортированному списку."""
    position = q * (len(ordered) - 1)
    low = math.floor(position)
    high = min(low + 1, len(ordered) - 1)
    return ordered[low] + (ordered[high] - ordered[low]) * (position - low)


def central_intervals(ordered: Sequence[float], shift: float = 0.0) -> tuple[Interval, ...]:
    return tuple(
        Interval(
            level,
            shift + quantile(ordered, (1 - level) / 2),
            shift + quantile(ordered, (1 + level) / 2),
        )
        for level in INTERVAL_LEVELS
    )


def smoothed_share(hits: int, total: int) -> float:
    return (hits + 1) / (total + 2)


class ZeroChange:
    name = "zero"
    version = "1"
    params: Mapping[str, object] = {}

    def fit(self, train: Sequence[TrainingExample]) -> None:
        self._abs = sorted(abs(e.target) for e in train)

    def predict(self, snapshot: Snapshot) -> Forecast:
        intervals = tuple(
            Interval(level, -quantile(self._abs, level), quantile(self._abs, level))
            for level in INTERVAL_LEVELS
        )
        return Forecast(0.0, 0.5, intervals)


class _Unconditional:
    """Распределение исходов в обучении, не зависящее от текущего состояния."""

    version = "1"
    params: Mapping[str, object] = {}

    def fit(self, train: Sequence[TrainingExample]) -> None:
        ordered = sorted(e.target for e in train)
        self._point = self._center(ordered)
        self._p_up = smoothed_share(sum(1 for y in ordered if y > 0), len(ordered))
        self._intervals = central_intervals(ordered)

    def predict(self, snapshot: Snapshot) -> Forecast:
        return Forecast(self._point, self._p_up, self._intervals)

    def _center(self, ordered: Sequence[float]) -> float:
        raise NotImplementedError


class HistoricalMedian(_Unconditional):
    name = "historical_median"

    def _center(self, ordered: Sequence[float]) -> float:
        return statistics.median(ordered)


class UnconditionalMean(_Unconditional):
    """Среднее, безусловная частота роста и эмпирические квантили."""

    name = "unconditional"

    def _center(self, ordered: Sequence[float]) -> float:
        return statistics.fmean(ordered)


def solve(matrix: list[list[float]], vector: list[float]) -> list[float]:
    """Гаусс с выбором ведущего элемента; матрица ridge положительно определена."""
    size = len(vector)
    rows = [[*row, value] for row, value in zip(matrix, vector, strict=True)]
    for col in range(size):
        pivot = max(range(col, size), key=lambda r: abs(rows[r][col]))
        rows[col], rows[pivot] = rows[pivot], rows[col]
        for r in range(col + 1, size):
            factor = rows[r][col] / rows[col][col]
            for c in range(col, size + 1):
                rows[r][c] -= factor * rows[col][c]
    result = [0.0] * size
    for r in reversed(range(size)):
        tail = sum(rows[r][c] * result[c] for c in range(r + 1, size))
        result[r] = (rows[r][size] - tail) / rows[r][r]
    return result


class PriceRidge:
    """Гребневая регрессия на ценовых признаках; разброс — из остатков обучения."""

    name = "price_ridge"
    version = "1"

    def __init__(self, penalty: float = 10.0, max_z: float = 5.0) -> None:
        self._penalty = penalty
        self._max_z = max_z
        self._mean: list[float] = []
        self._std: list[float] = []
        self._beta: list[float] = []
        self._intercept = 0.0
        self._residuals: list[float] = []

    @property
    def params(self) -> Mapping[str, object]:
        return {"penalty": self._penalty, "max_z": self._max_z, "features": list(FEATURE_NAMES)}

    def _scale(self, row: Sequence[float]) -> list[float]:
        return [(x - m) / s for x, m, s in zip(row, self._mean, self._std, strict=True)]

    def fit(self, train: Sequence[TrainingExample]) -> None:
        pairs = [
            (features, e.target)
            for e in train
            if (features := price_features(e.snapshot.history)) is not None
        ]
        if len(pairs) <= len(FEATURE_NAMES):
            self._beta = []
            return
        columns = list(zip(*(f for f, _ in pairs), strict=True))
        # Масштабирование только по обучающей части.
        self._mean = [statistics.fmean(c) for c in columns]
        self._std = [statistics.pstdev(c) or 1.0 for c in columns]
        x = [self._scale(f) for f, _ in pairs]
        self._intercept = statistics.fmean(y for _, y in pairs)
        y = [target - self._intercept for _, target in pairs]
        size = len(FEATURE_NAMES)
        gram = [
            [sum(r[i] * r[j] for r in x) + (self._penalty if i == j else 0.0) for j in range(size)]
            for i in range(size)
        ]
        moment = [sum(r[i] * t for r, t in zip(x, y, strict=True)) for i in range(size)]
        self._beta = solve(gram, moment)
        self._residuals = sorted(target - self._point(f) for f, target in pairs)

    def _point(self, features: Sequence[float]) -> float:
        scaled = self._scale(features)
        return self._intercept + sum(b * z for b, z in zip(self._beta, scaled, strict=True))

    def predict(self, snapshot: Snapshot) -> Forecast:
        features = price_features(snapshot.history)
        if features is None:
            return Forecast.abstain("insufficient_history")
        if not self._beta:
            return Forecast.abstain("insufficient_training")
        if max(abs(z) for z in self._scale(features)) > self._max_z:
            return Forecast.abstain("out_of_distribution")
        point = self._point(features)
        ups = sum(1 for r in self._residuals if point + r > 0)
        return Forecast(
            point,
            smoothed_share(ups, len(self._residuals)),
            central_intervals(self._residuals, shift=point),
        )


class SignMomentum:
    """Простой momentum: исходы обучения делятся по знаку хода за 20 сессий.

    Прогноз — медиана, доля роста и квантили той половины, в которой рынок сейчас.
    """

    name = "momentum"
    version = "1"
    params: Mapping[str, object] = {"window_sessions": 20}
    _WINDOW = FEATURE_NAMES.index("ret_20")

    def fit(self, train: Sequence[TrainingExample]) -> None:
        self._sides: dict[bool, list[float]] = {True: [], False: []}
        for e in train:
            features = price_features(e.snapshot.history)
            if features is not None:
                self._sides[features[self._WINDOW] > 0].append(e.target)
        for side in self._sides.values():
            side.sort()

    def predict(self, snapshot: Snapshot) -> Forecast:
        features = price_features(snapshot.history)
        if features is None:
            return Forecast.abstain("insufficient_history")
        side = self._sides[features[self._WINDOW] > 0]
        if len(side) < 20:  # при меньшем числе крайний квантиль лежит за последним наблюдением
            return Forecast.abstain("insufficient_training")
        return Forecast(
            statistics.median(side),
            smoothed_share(sum(1 for y in side if y > 0), len(side)),
            central_intervals(side),
        )


NAIVE_BASELINES = ("zero", "historical_median", "unconditional")
SIMPLE_PRICE_MODEL = "price_ridge"
MOMENTUM = "momentum"  # ещё один эталон для внешних моделей; сам на преимущество не проверяется

BASELINES: dict[str, PredictorFactory] = {
    "zero": lambda _seed: ZeroChange(),
    "historical_median": lambda _seed: HistoricalMedian(),
    "unconditional": lambda _seed: UnconditionalMean(),
    "momentum": lambda _seed: SignMomentum(),
    "price_ridge": lambda _seed: PriceRidge(),
}

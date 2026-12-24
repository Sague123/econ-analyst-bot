"""Интеграционный контракт: наблюдение, исторический снимок, прогноз, предиктор.

Ядро из другой ветки подключается к стенду только через эти типы
(или через JSON-протокол из external.py, если ядро не на Python).
"""

from __future__ import annotations

import math
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass, field
from datetime import datetime
from types import MappingProxyType
from typing import Protocol

CONTRACT_VERSION = "1"
INTERVAL_LEVELS: tuple[float, ...] = (0.5, 0.8, 0.9)


class LeakageError(Exception):
    """В прошлое попало то, что тогда ещё не было известно."""


def require_aware(moment: datetime, what: str) -> None:
    if moment.utcoffset() is None:
        raise ValueError(f"{what}: время без часового пояса: {moment.isoformat()}")


@dataclass(frozen=True)
class Observation:
    """Одна точка ряда. value — цена инструмента или значение контекстного ряда."""

    series_id: str
    observed_at: datetime  # момент, к которому относится значение (закрытие бара)
    available_at: datetime  # момент, с которого значение реально можно было знать
    value: float
    volume: float | None
    source: str
    revision: int = 0

    def __post_init__(self) -> None:
        require_aware(self.observed_at, "observed_at")
        require_aware(self.available_at, "available_at")
        if self.available_at < self.observed_at:
            raise LeakageError(
                f"{self.series_id} {self.observed_at.isoformat()}: available_at раньше observed_at"
            )
        if not math.isfinite(self.value):
            raise ValueError(f"{self.series_id}: значение не конечно")


@dataclass(frozen=True)
class Withdrawal:
    """Источник отозвал значение: с available_at и до следующей ревизии его нет. Это не ноль."""

    series_id: str
    observed_at: datetime
    available_at: datetime
    source: str
    revision: int

    def __post_init__(self) -> None:
        require_aware(self.observed_at, "observed_at")
        require_aware(self.available_at, "available_at")
        if self.available_at < self.observed_at:
            raise LeakageError(
                f"{self.series_id} {self.observed_at.isoformat()}: available_at раньше observed_at"
            )


Version = Observation | Withdrawal


@dataclass(frozen=True)
class Snapshot:
    """Всё, что было известно об инструменте на момент as_of. Больше предиктор не получает."""

    instrument: str
    as_of: datetime
    history: tuple[Observation, ...]  # по возрастанию observed_at
    context: Mapping[str, tuple[Observation, ...]] = field(default_factory=dict)
    # Остальные версии, известные к as_of: заменённые значения и отзывы. Нужны моделям,
    # которые сами ходят по прошлым датам и на каждую должны видеть тогдашнее значение.
    vintages: tuple[Version, ...] = ()

    def __post_init__(self) -> None:
        require_aware(self.as_of, "as_of")
        object.__setattr__(self, "context", MappingProxyType(dict(self.context)))
        for series in (self.history, *self.context.values()):
            previous: datetime | None = None
            for obs in series:
                if obs.available_at > self.as_of:
                    raise LeakageError(
                        f"{obs.series_id}: значение с available_at {obs.available_at.isoformat()} "
                        f"в снимке на {self.as_of.isoformat()}"
                    )
                if previous is not None and obs.observed_at <= previous:
                    raise ValueError(f"{obs.series_id}: снимок не упорядочен по observed_at")
                previous = obs.observed_at
        for version in self.vintages:
            if version.available_at > self.as_of:
                raise LeakageError(
                    f"{version.series_id}: версия с available_at "
                    f"{version.available_at.isoformat()} в снимке на {self.as_of.isoformat()}"
                )


@dataclass(frozen=True)
class TrainingExample:
    snapshot: Snapshot
    target: float  # лог-доходность за горизонт
    label_known_at: datetime  # с этого момента исход был известен
    outcome_at: datetime | None = None  # закрытие, на котором взят исход
    evidence: str = ""  # худшее происхождение среди использованных цен: см. data.EVIDENCE


@dataclass(frozen=True)
class Interval:
    level: float
    low: float
    high: float


@dataclass(frozen=True)
class RawFrequency:
    """Доля выросших в выборке модели: описание прошлого, а не вероятность, Brier не считается."""

    share: float
    n: int

    def __post_init__(self) -> None:
        if self.n < 1 or not 0.0 <= self.share <= 1.0:
            raise ValueError("raw_frequency: нужны n >= 1 и доля в [0, 1]")


@dataclass(frozen=True)
class Forecast:
    """Прогноз лог-доходности за горизонт либо отказ с причиной.

    Любая часть может отсутствовать, но не все сразу; каждая метрика считается только там,
    где есть её часть. p_up — вероятность, за которую модель отвечает: её проверяют Brier
    и калибровка. Непроверенную частоту передают в raw_frequency, а p_up оставляют None.
    """

    point: float | None
    p_up: float | None  # вероятность доходности строго больше нуля
    intervals: tuple[Interval, ...] = ()
    abstain_reason: str | None = None
    meta: Mapping[str, object] | None = None  # основания прогноза: ссылки, версии, причины отказа
    raw_frequency: RawFrequency | None = None

    @classmethod
    def abstain(cls, reason: str, meta: Mapping[str, object] | None = None) -> Forecast:
        return cls(point=None, p_up=None, abstain_reason=reason, meta=meta)

    @property
    def direction(self) -> int | None:
        """Знак точки; без точки — по вероятности. Ноль и 0.5 направления не дают."""
        lean = self.point
        if lean is None and self.p_up is not None:
            lean = self.p_up - 0.5
        return None if not lean else 1 if lean > 0 else -1

    @property
    def abstained(self) -> bool:
        return self.abstain_reason is not None

    def __post_init__(self) -> None:
        if self.abstain_reason is not None:
            numbers = (self.point, self.p_up, self.raw_frequency)
            if any(x is not None for x in numbers) or self.intervals:
                raise ValueError("отказ от прогноза не должен содержать чисел")
            return
        if self.point is None and self.p_up is None and not self.intervals:
            raise ValueError("пустой прогноз: нет ни точки, ни вероятности, ни интервалов")
        if self.point is not None and not math.isfinite(self.point):
            raise ValueError("point должен быть конечным числом")
        if self.p_up is not None and not 0.0 <= self.p_up <= 1.0:
            raise ValueError("p_up должен быть в [0, 1]")
        if self.intervals and tuple(i.level for i in self.intervals) != INTERVAL_LEVELS:
            raise ValueError(f"нужны интервалы уровней {INTERVAL_LEVELS}")
        for i in self.intervals:
            if not (math.isfinite(i.low) and math.isfinite(i.high) and i.low <= i.high):
                raise ValueError(f"некорректный интервал уровня {i.level}")


class Predictor(Protocol):
    """Стенд создаёт новый экземпляр на каждый фолд: fit один раз, затем predict по порядку."""

    name: str
    version: str

    @property
    def params(self) -> Mapping[str, object]: ...

    def fit(self, train: Sequence[TrainingExample]) -> None: ...

    def predict(self, snapshot: Snapshot) -> Forecast: ...


PredictorFactory = Callable[[int], Predictor]  # аргумент — seed

"""Точки прогноза (снимок на ежедневную отметку) и их исходы через горизонт."""

from __future__ import annotations

import bisect
import math
from collections import Counter
from collections.abc import Sequence
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone

from mvlab.config import EvalConfig
from mvlab.contracts import Observation, Snapshot, TrainingExample
from mvlab.data import DataError, Dataset, PointInTimeView
from mvlab.features import MIN_HISTORY


@dataclass(frozen=True)
class SampleSet:
    samples: list[TrainingExample]  # по возрастанию as_of, только с известным исходом
    excluded: dict[str, int]


class _Outcomes:
    def __init__(self, rows: Sequence[Observation]) -> None:
        self.vintages: dict[datetime, list[Observation]] = {}
        for obs in rows:  # rows уже упорядочены по available_at
            self.vintages.setdefault(obs.observed_at, []).append(obs)
        self.times = sorted(self.vintages)

    def resolve(
        self, as_of: datetime, base_at: datetime, config: EvalConfig
    ) -> tuple[float, datetime] | str:
        end = as_of + timedelta(days=config.horizon_days)
        if self.times[-1] < end:
            return "unresolved"
        end_at = self.times[bisect.bisect_right(self.times, end) - 1]
        if end_at <= base_at:
            return "no_new_observation_in_horizon"
        if end - end_at > timedelta(days=config.max_staleness_days):
            return "stale_at_horizon"
        first = self.vintages[end_at][0]  # первая опубликованная версия исхода
        known_at = max(end, first.available_at)
        base = max(
            (o for o in self.vintages[base_at] if o.available_at <= known_at),
            key=lambda o: o.revision,
        )
        if base.value <= 0 or first.value <= 0:
            return "non_positive_value"
        return math.log(first.value / base.value), known_at


def build_samples(dataset: Dataset, instrument: str, config: EvalConfig) -> SampleSet:
    if instrument not in dataset.series:
        raise DataError(f"в данных нет ряда {instrument}; есть: {sorted(dataset.series)}")
    rows = dataset.series[instrument]
    outcomes = _Outcomes(rows)
    views = {sid: PointInTimeView(r) for sid, r in dataset.series.items()}
    staleness = timedelta(days=config.max_staleness_days)

    day = rows[0].available_at.astimezone(timezone.utc)
    as_of = day.replace(hour=config.decision_hour_utc, minute=0, second=0, microsecond=0)
    if as_of < day:
        as_of += timedelta(days=1)
    last = rows[-1].available_at

    samples: list[TrainingExample] = []
    excluded: Counter[str] = Counter()
    previous_base: datetime | None = None
    while as_of <= last + timedelta(days=1):
        for view in views.values():
            view.advance(as_of)
        history = views[instrument].tail(config.history_limit)
        moment, as_of = as_of, as_of + timedelta(days=1)
        # Прогноз только там, где появился новый бар: выходные не заполняются копиями пятницы.
        if not history or history[-1].observed_at == previous_base:
            continue
        previous_base = history[-1].observed_at
        if moment - previous_base > staleness:
            excluded["stale_at_origin"] += 1
            continue
        # признакам нужен логарифм только последних MIN_HISTORY значений
        if any(o.value <= 0 for o in history[-MIN_HISTORY:]):
            excluded["non_positive_value"] += 1
            continue
        resolved = outcomes.resolve(moment, previous_base, config)
        if isinstance(resolved, str):
            excluded[resolved] += 1
            continue
        context = {
            sid: view.tail(config.history_limit) for sid, view in views.items() if sid != instrument
        }
        snapshot = Snapshot(instrument, moment, history, context)
        samples.append(TrainingExample(snapshot, resolved[0], resolved[1]))
    return SampleSet(samples, dict(sorted(excluded.items())))

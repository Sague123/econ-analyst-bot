"""Walk-forward и финальный holdout с purge и embargo по горизонту прогноза."""

from __future__ import annotations

from collections.abc import Sequence
from dataclasses import dataclass
from datetime import datetime, timedelta

from mvlab.config import EvalConfig
from mvlab.contracts import LeakageError, TrainingExample
from mvlab.data import DataError


@dataclass(frozen=True)
class Fold:
    cutoff: datetime  # начало тестового окна
    train: list[TrainingExample]
    test: list[TrainingExample]


@dataclass(frozen=True)
class Split:
    holdout_start: datetime
    holdout_derived: bool  # граница вычислена из доли и поедет при росте данных
    development: list[Fold]
    holdout: Fold


def training_set(
    samples: Sequence[TrainingExample], cutoff: datetime, config: EvalConfig
) -> list[TrainingExample]:
    """Purge + embargo: исход обучающей точки известен не позже cutoff - embargo."""
    limit = cutoff - timedelta(days=config.embargo_days)
    start = (
        None
        if config.train_window_days is None
        else limit - timedelta(days=config.train_window_days)
    )
    chosen = [
        s
        for s in samples
        if s.label_known_at <= limit and (start is None or s.snapshot.as_of >= start)
    ]
    assert_no_overlap(chosen, cutoff, config)
    return chosen


def assert_no_overlap(
    train: Sequence[TrainingExample], cutoff: datetime, config: EvalConfig
) -> None:
    embargo = timedelta(days=config.embargo_days)
    horizon = timedelta(days=config.horizon_days)
    for s in train:
        ends = s.outcome_at if config.horizon_sessions is not None else None
        if (ends or s.snapshot.as_of + horizon) + embargo > cutoff:
            raise LeakageError(
                f"обучающая точка {s.snapshot.as_of.date()} пересекается с тестом с {cutoff.date()}"
            )


def split(samples: Sequence[TrainingExample], config: EvalConfig) -> Split:
    if not samples:
        raise DataError("нет ни одной точки с известным исходом")
    holdout_start = config.holdout_moment()
    derived = holdout_start is None
    if holdout_start is None:
        index = int(len(samples) * (1 - config.holdout_fraction))
        holdout_start = samples[index].snapshot.as_of

    holdout_test = [s for s in samples if s.snapshot.as_of >= holdout_start]
    holdout = Fold(holdout_start, training_set(samples, holdout_start, config), holdout_test)

    # Исходы разработки не должны заглядывать в цены holdout.
    development = [s for s in samples if s.label_known_at <= holdout_start]
    folds: list[Fold] = []
    step = timedelta(days=config.test_fold_days)
    cutoff = next(
        (
            s.snapshot.as_of
            for s in development
            if len(training_set(samples, s.snapshot.as_of, config)) >= config.min_train
        ),
        None,
    )
    while cutoff is not None and development and cutoff <= development[-1].snapshot.as_of:
        test = [s for s in development if cutoff <= s.snapshot.as_of < cutoff + step]
        train = training_set(samples, cutoff, config)
        if test and len(train) >= config.min_train:
            folds.append(Fold(cutoff, train, test))
        cutoff += step
    return Split(holdout_start, derived, folds, holdout)

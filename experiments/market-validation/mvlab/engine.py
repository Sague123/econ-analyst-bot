"""Прогон моделей по фолдам: новая модель на фолд, fit на обучении, predict по порядку."""

from __future__ import annotations

from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from datetime import datetime

from mvlab import regimes
from mvlab.contracts import Forecast, Predictor, PredictorFactory, TrainingExample
from mvlab.splits import Fold


@dataclass(frozen=True)
class Row:
    instrument: str
    as_of: datetime
    target: float
    regime: str
    forecasts: Mapping[str, Forecast]
    label_known_at: datetime | None = None
    fold_cutoff: datetime | None = None
    base_at: datetime | None = None  # закрытие, от которого отсчитан исход
    outcome_at: datetime | None = None
    evidence: str = ""
    context_regime: str | None = None


def close(model: Predictor) -> None:
    closer = getattr(model, "close", None)
    if callable(closer):
        closer()


def forecast_fold(
    factory: PredictorFactory, fold: Fold, test: Sequence[TrainingExample], seed: int
) -> list[Forecast]:
    model = factory(seed)
    try:
        model.fit(tuple(fold.train))
        # predict получает только снимок: исход и его время до предиктора не доходят.
        return [model.predict(s.snapshot) for s in test]
    finally:
        close(model)


def run_folds(
    folds: Sequence[Fold],
    factories: Mapping[str, PredictorFactory],
    seed: int,
    context_regime: str | None = None,
) -> list[Row]:
    rows: list[Row] = []
    for fold in folds:
        if not fold.test or not fold.train:
            continue
        by_model = {n: forecast_fold(f, fold, fold.test, seed) for n, f in factories.items()}
        threshold = regimes.vol_threshold(fold.train)
        rows.extend(
            Row(
                sample.snapshot.instrument,
                sample.snapshot.as_of,
                sample.target,
                regimes.label(sample.snapshot, threshold),
                {name: forecasts[i] for name, forecasts in by_model.items()},
                sample.label_known_at,
                fold.cutoff,
                sample.snapshot.history[-1].observed_at,
                sample.outcome_at,
                sample.evidence,
                regimes.context_label(sample.snapshot, context_regime),
            )
            for i, sample in enumerate(fold.test)
        )
    return rows

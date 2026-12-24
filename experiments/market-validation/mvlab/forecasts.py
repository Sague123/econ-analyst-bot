"""Журнал прогнозов прогона: каждая точка, каждый прогноз и отказ — с основаниями и исходом."""

from __future__ import annotations

from dataclasses import asdict
from typing import Any

from mvlab.contracts import Forecast
from mvlab.engine import Row


def _forecast(forecast: Forecast) -> dict[str, Any]:
    payload: dict[str, Any]
    if forecast.abstained:  # у отказа нет ни одного числа, в том числе нуля
        payload = {"abstain_reason": forecast.abstain_reason}
    else:
        payload = {
            "point": forecast.point,
            "p_up": forecast.p_up,
            "intervals": [asdict(i) for i in forecast.intervals] or None,
        }
        if forecast.raw_frequency is not None:
            payload["raw_frequency"] = {**asdict(forecast.raw_frequency), "calibrated": False}
    if forecast.meta is not None:
        payload["meta"] = dict(forecast.meta)
    return payload


def record(stage: str, row: Row) -> dict[str, Any]:
    return {
        "stage": stage,
        "instrument": row.instrument,
        "as_of": row.as_of.isoformat(),
        "fold_cutoff": row.fold_cutoff.isoformat() if row.fold_cutoff else None,
        "evidence": row.evidence,
        "regime": row.regime,
        "context_regime": row.context_regime,
        "target": row.target,
        "label_known_at": row.label_known_at.isoformat() if row.label_known_at else None,
        "forecasts": {name: _forecast(f) for name, f in row.forecasts.items()},
    }

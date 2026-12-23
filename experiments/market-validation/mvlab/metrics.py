"""MAE, Brier, калибровка, покрытие интервалов, отказы, разрезы по режимам."""

from __future__ import annotations

import statistics
from collections import Counter
from collections.abc import Sequence
from dataclasses import asdict
from typing import Any

from mvlab import stats
from mvlab.config import EvalConfig
from mvlab.contracts import INTERVAL_LEVELS, Forecast
from mvlab.engine import Row


def abs_error(forecast: Forecast, target: float) -> float:
    assert forecast.point is not None
    return abs(forecast.point - target)


def brier(forecast: Forecast, target: float) -> float:
    assert forecast.p_up is not None
    return (forecast.p_up - (1.0 if target > 0 else 0.0)) ** 2


def covered(forecast: Forecast, target: float, index: int) -> float:
    interval = forecast.intervals[index]
    return 1.0 if interval.low <= target <= interval.high else 0.0


def calibration(pairs: Sequence[tuple[float, bool]], bins: int) -> dict[str, Any]:
    table = []
    error = 0.0
    for i in range(bins):
        members = [(p, up) for p, up in pairs if min(int(p * bins), bins - 1) == i]
        if not members:
            continue
        predicted = statistics.fmean(p for p, _ in members)
        observed = statistics.fmean(1.0 if up else 0.0 for _, up in members)
        error += len(members) * abs(predicted - observed)
        table.append(
            {
                "bin": [i / bins, (i + 1) / bins],
                "n": len(members),
                "mean_p_up": predicted,
                "share_up": observed,
            }
        )
    return {"ece": error / len(pairs) if pairs else None, "bins": table}


def _point_metrics(rows: Sequence[Row], model: str, config: EvalConfig) -> dict[str, Any]:
    done = [(r, r.forecasts[model]) for r in rows if not r.forecasts[model].abstained]
    result: dict[str, Any] = {
        "n": len(done),
        "n_effective": stats.non_overlapping([r.as_of for r, _ in done], config.horizon_days),
    }
    if done:
        result["mae"] = statistics.fmean(abs_error(f, r.target) for r, f in done)
        result["brier"] = statistics.fmean(brier(f, r.target) for r, f in done)
    return result


def evaluate_model(rows: Sequence[Row], model: str, config: EvalConfig, key: str) -> dict[str, Any]:
    result = _point_metrics(rows, model, config)
    done = [(r, r.forecasts[model]) for r in rows if not r.forecasts[model].abstained]
    reasons = Counter(
        reason for r in rows if (reason := r.forecasts[model].abstain_reason) is not None
    )
    result["n_total"] = len(rows)
    result["abstain_rate"] = 1 - len(done) / len(rows) if rows else None
    result["abstain_reasons"] = dict(sorted(reasons.items()))
    if not done:
        return result

    times = [r.as_of for r, _ in done]
    coverage = {}
    for index, level in enumerate(INTERVAL_LEVELS):
        hits = [covered(f, r.target, index) for r, f in done]
        rng = stats.seeded(config.seed, key, model, f"coverage{level}")
        estimate = asdict(
            stats.estimate_mean(hits, times, config.block_days, config.bootstrap_samples, rng)
        )
        del estimate["p_value"]
        estimate["mean_width"] = statistics.fmean(
            f.intervals[index].high - f.intervals[index].low for _, f in done
        )
        coverage[str(level)] = estimate
    result["coverage"] = coverage
    result["calibration"] = calibration(
        [(f.p_up, r.target > 0) for r, f in done if f.p_up is not None], config.calibration_bins
    )

    regimes: dict[str, Any] = {}
    for name in sorted({r.regime for r in rows}):
        subset = [r for r in rows if r.regime == name]
        cell = _point_metrics(subset, model, config)
        inside = [
            covered(r.forecasts[model], r.target, INTERVAL_LEVELS.index(0.8))
            for r in subset
            if not r.forecasts[model].abstained
        ]
        if inside:
            cell["coverage_0.8"] = statistics.fmean(inside)
        cell["n_total"] = len(subset)
        cell["sparse"] = cell["n_effective"] < 30
        regimes[name] = cell
    result["regimes"] = regimes
    return result

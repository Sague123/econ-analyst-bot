"""MAE, направление, Brier, калибровка, покрытие, отказы, разрезы по режимам и происхождению.

Метрика считается только по прогнозам, где есть её часть: Brier и калибровка — по p_up,
покрытие — по интервалам, направление — по знаку точки. Нет части — нет и числа.
"""

from __future__ import annotations

import statistics
from collections import Counter
from collections.abc import Callable, Sequence
from dataclasses import asdict
from typing import Any

from mvlab import stats
from mvlab.config import EvalConfig
from mvlab.contracts import INTERVAL_LEVELS, Forecast
from mvlab.engine import Row

SPARSE = 30  # меньше неперекрывающихся исходов — ячейка только для справки


def abs_error(forecast: Forecast, target: float) -> float | None:
    return None if forecast.point is None else abs(forecast.point - target)


def brier(forecast: Forecast, target: float) -> float | None:
    if forecast.p_up is None:
        return None
    return (forecast.p_up - (1.0 if target > 0 else 0.0)) ** 2


def direction_hit(forecast: Forecast, target: float) -> float | None:
    """Угадан ли знак. Нулевой прогноз и нулевой исход направления не имеют."""
    if forecast.direction is None or target == 0:
        return None
    return 1.0 if (target > 0) == (forecast.direction > 0) else 0.0


def covered(forecast: Forecast, target: float, index: int) -> float | None:
    if not forecast.intervals:
        return None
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


def effective_n(rows: Sequence[Row], config: EvalConfig) -> int:
    if config.horizon_sessions is None:
        return stats.non_overlapping([r.as_of for r in rows], config.horizon_days)
    return stats.non_overlapping_windows(
        [(r.base_at, r.outcome_at) for r in rows if r.base_at and r.outcome_at]
    )


Metric = Callable[[Forecast, float], float | None]


def _pairs(rows: Sequence[Row], model: str, metric: Metric) -> list[tuple[Row, float]]:
    found = []
    for r in rows:
        if not r.forecasts[model].abstained:
            value = metric(r.forecasts[model], r.target)
            if value is not None:
                found.append((r, value))
    return found


def point_metrics(rows: Sequence[Row], model: str, config: EvalConfig) -> dict[str, Any]:
    done = [r for r in rows if not r.forecasts[model].abstained]
    result: dict[str, Any] = {"n": len(done), "n_effective": effective_n(done, config)}
    if done:
        result["share_up"] = statistics.fmean(1.0 if r.target > 0 else 0.0 for r in done)
    for name, metric in (("mae", abs_error), ("brier", brier), ("direction", direction_hit)):
        values = [v for _, v in _pairs(rows, model, metric)]
        if values:
            result[name] = statistics.fmean(values)
            result[f"n_{name}"] = len(values)
    return result


def matched(rows: Sequence[Row], candidate: str, config: EvalConfig) -> dict[str, Any]:
    """Все модели на одних точках: только там, где не отказался ни кандидат, ни эталон."""
    common = [r for r in rows if not any(f.abstained for f in r.forecasts.values())]
    names = sorted(rows[0].forecasts) if rows else []
    return {
        "candidate": candidate,
        "n": len(common),
        "n_effective": effective_n(common, config),
        "models": {n: point_metrics(common, n, config) for n in names} if common else {},
    }


def stability(rows: Sequence[Row], candidate: str, reference: str) -> dict[str, Any]:
    """Выигрыш по MAE на общих точках: по режимам, по ходу ряда контекста и по годам."""
    groups: dict[str, dict[str, list[Row]]] = {"regime": {}, "context": {}, "year": {}}
    for r in rows:
        if r.forecasts[candidate].point is None or r.forecasts[reference].point is None:
            continue
        groups["regime"].setdefault(r.regime, []).append(r)
        if r.context_regime is not None:
            groups["context"].setdefault(r.context_regime, []).append(r)
        groups["year"].setdefault(str(r.as_of.year), []).append(r)
    result: dict[str, Any] = {"reference": reference}
    for kind, cells in groups.items():
        skills = {}
        for name, members in sorted(cells.items()):
            ours = sum(v for _, v in _pairs(members, candidate, abs_error))
            theirs = sum(v for _, v in _pairs(members, reference, abs_error))
            skills[name] = {"n": len(members), "skill": 1 - ours / theirs if theirs > 0 else 0.0}
        result[kind] = skills
        result[f"{kind}_positive"] = sum(1 for c in skills.values() if c["skill"] > 0)
    return result


def evaluate_model(rows: Sequence[Row], model: str, config: EvalConfig, key: str) -> dict[str, Any]:
    result = point_metrics(rows, model, config)
    done = [(r, r.forecasts[model]) for r in rows if not r.forecasts[model].abstained]
    reasons = Counter(
        reason for r in rows if (reason := r.forecasts[model].abstain_reason) is not None
    )
    result["n_total"] = len(rows)
    result["abstain_rate"] = 1 - len(done) / len(rows) if rows else None
    result["abstain_reasons"] = dict(sorted(reasons.items()))
    if not done:
        return result

    def estimate(name: str, pairs: Sequence[tuple[Row, float]]) -> dict[str, Any]:
        rng = stats.seeded(config.seed, key, model, name)
        values = [v for _, v in pairs]
        times = [r.as_of for r, _ in pairs]
        cell = asdict(
            stats.estimate_mean(values, times, config.block_days, config.bootstrap_samples, rng)
        )
        del cell["p_value"]
        return cell

    hits = _pairs(rows, model, direction_hit)
    if hits:
        result["direction_estimate"] = estimate("direction", hits)

    with_intervals = [(r, f) for r, f in done if f.intervals]
    if with_intervals:
        coverage = {}
        for index, level in enumerate(INTERVAL_LEVELS):
            inside = _pairs(rows, model, lambda f, y, i=index: covered(f, y, i))  # type: ignore[misc]
            cell = estimate(f"coverage{level}", inside)
            cell["mean_width"] = statistics.fmean(
                f.intervals[index].high - f.intervals[index].low for _, f in with_intervals
            )
            coverage[str(level)] = cell
        result["coverage"] = coverage

    probabilities = [(f.p_up, r.target > 0) for r, f in done if f.p_up is not None]
    if probabilities:
        result["calibration"] = calibration(probabilities, config.calibration_bins)
    raw = [f.raw_frequency for _, f in done if f.raw_frequency is not None]
    if raw:
        result["raw_frequency"] = {
            "calibrated": False,
            "n": len(raw),
            "mean_share": statistics.fmean(x.share for x in raw),
            "min_sample": min(x.n for x in raw),
        }

    middle = INTERVAL_LEVELS.index(0.8)
    regimes: dict[str, Any] = {}
    for name in sorted({r.regime for r in rows}):
        subset = [r for r in rows if r.regime == name]
        cell = point_metrics(subset, model, config)
        inside = _pairs(subset, model, lambda f, y: covered(f, y, middle))
        if inside:
            cell["coverage_0.8"] = statistics.fmean(v for _, v in inside)
        cell["n_total"] = len(subset)
        cell["sparse"] = cell["n_effective"] < SPARSE
        regimes[name] = cell
    result["regimes"] = regimes
    result["evidence"] = {
        grade: point_metrics([r for r in rows if r.evidence == grade], model, config)
        for grade in sorted({r.evidence for r in rows})
    }
    return result

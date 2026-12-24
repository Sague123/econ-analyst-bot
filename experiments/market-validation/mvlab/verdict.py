"""Сравнение с базовыми моделями и правила, при которых преимущество считается показанным.

Правила зафиксированы до прогона. Всё, что их не прошло, называется «не доказано».
"""

from __future__ import annotations

import math
from collections.abc import Callable, Sequence
from dataclasses import asdict
from typing import Any

from mvlab import stats
from mvlab.config import EvalConfig
from mvlab.contracts import Forecast
from mvlab.engine import Row
from mvlab.metrics import abs_error, brier

METRICS: dict[str, Callable[[Forecast, float], float | None]] = {"mae": abs_error, "brier": brier}


MISSING_PART = {
    "mae": "модель не даёт точечного прогноза",
    "brier": "модель не даёт откалиброванной вероятности: сырая частота по Brier не оценивается",
}


def bootstrap_size(config: EvalConfig, comparisons: int) -> int:
    """Порог alpha/m должен быть достижим: минимальное p равно 1/(B+1)."""
    return max(config.bootstrap_samples, math.ceil(2 * comparisons / config.alpha))


def compare(
    rows: Sequence[Row],
    candidate: str,
    reference: str,
    config: EvalConfig,
    comparisons: int,
    key: str,
) -> dict[str, Any]:
    common = [
        r
        for r in rows
        if not r.forecasts[candidate].abstained and not r.forecasts[reference].abstained
    ]
    result: dict[str, Any] = {"n": len(common)}
    if not common:
        return result
    for metric, loss in METRICS.items():
        # Точка входит, только если метрика есть у обоих: без вероятности нет и Brier.
        pairs = [
            (r.as_of, a, b)
            for r in common
            if (a := loss(r.forecasts[candidate], r.target)) is not None
            and (b := loss(r.forecasts[reference], r.target)) is not None
        ]
        if not pairs:
            continue
        times = [p[0] for p in pairs]
        ours = [p[1] for p in pairs]
        theirs = [p[2] for p in pairs]
        rng = stats.seeded(config.seed, key, candidate, reference, metric)
        estimate = stats.estimate_mean(
            [b - a for a, b in zip(ours, theirs, strict=True)],
            times,
            config.block_days,
            bootstrap_size(config, comparisons),
            rng,
        )
        total = sum(theirs)
        result[metric] = {
            "skill": 1 - sum(ours) / total if total > 0 else 0.0,
            "loss_reduction": asdict(estimate),
        }
    return result


def _beats_all(stage: dict[str, Any], references: Sequence[str], metric: str, limit: float) -> bool:
    cells = [stage["comparisons"][ref].get(metric) for ref in references]
    return all(
        c is not None and c["skill"] > 0 and c["loss_reduction"]["p_value"] < limit for c in cells
    )


def judge(
    metric: str,
    candidate: str,
    references: Sequence[str],
    development: dict[str, Any],
    holdout: dict[str, Any] | None,
    audit_failures: Sequence[dict[str, str]],
    prior_openings: int,
    comparisons: int,
    config: EvalConfig,
) -> dict[str, Any]:
    """development/holdout: {"model": метрики кандидата, "comparisons": {эталон: ...}}."""
    limit = config.alpha / comparisons
    stages = [s for s in (development, holdout) if s is not None]
    judged = holdout if holdout is not None else development

    def verdict(status: str, reason: str) -> dict[str, Any]:
        return {"status": status, "reason": reason, "p_threshold": limit}

    broken = [f for f in audit_failures if f["model"] in (candidate, *references)]
    if broken:
        return verdict("invalid_leakage", f"аудит утечек не пройден: {broken[0]['check']}")
    for stage in stages:
        for ref in references:
            cell = stage["comparisons"][ref].get(metric)
            if cell is not None and cell["skill"] > config.suspicious_skill:
                return verdict(
                    "suspect_leakage",
                    f"выигрыш {cell['skill']:.0%} над {ref} неправдоподобен для этого горизонта: "
                    "проверьте данные и модель на утечку",
                )
    model = judged["model"]
    if model.get("n") and metric not in model:
        return verdict("not_applicable", MISSING_PART[metric])
    if model["n_effective"] < config.min_effective_n:
        return verdict(
            "insufficient_data",
            f"неперекрывающихся исходов {model['n_effective']} < {config.min_effective_n}",
        )
    if model["abstain_rate"] > config.max_abstain_rate:
        return verdict("insufficient_data", f"доля отказов {model['abstain_rate']:.0%}")
    if holdout is None:
        if _beats_all(development, references, metric, limit):
            return verdict(
                "preliminary_dev_only",
                "лучше всех эталонов на разработке; финальный holdout не открывался",
            )
        return verdict("not_proven", "на разработке нет значимого преимущества над всеми эталонами")
    if not _beats_all(holdout, references, metric, limit):
        return verdict("not_proven", "на holdout нет значимого преимущества над всеми эталонами")
    if any(development["comparisons"][r].get(metric, {}).get("skill", 0) <= 0 for r in references):
        return verdict("not_proven", "преимущество на holdout не подтверждается на разработке")
    if prior_openings:
        return verdict(
            "holdout_reused",
            f"holdout уже открывали с другими настройками ({prior_openings} раз): "
            "это больше не независимая проверка",
        )
    return verdict("evidence_on_holdout", "лучше всех эталонов на разработке и на holdout")

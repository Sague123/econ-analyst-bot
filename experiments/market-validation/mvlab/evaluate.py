"""Полный прогон: выборки, разбиение, модели, аудит, вердикты."""

from __future__ import annotations

import platform
from collections import Counter
from collections.abc import Mapping, Sequence
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from mvlab import __version__, leakage, ledger
from mvlab.config import EvalConfig
from mvlab.contracts import CONTRACT_VERSION, PredictorFactory
from mvlab.data import DataError, Dataset
from mvlab.engine import Row, close, run_folds
from mvlab.forecasts import record
from mvlab.metrics import evaluate_model, matched, stability
from mvlab.models import BASELINES, MOMENTUM, NAIVE_BASELINES, SIMPLE_PRICE_MODEL
from mvlab.samples import build_samples
from mvlab.simulate import simulate
from mvlab.splits import split
from mvlab.verdict import METRICS, compare, judge


def describe(factories: Mapping[str, PredictorFactory], seed: int) -> dict[str, Any]:
    described = {}
    for name, factory in factories.items():
        model = factory(seed)
        described[name] = {"version": model.version, "params": dict(model.params)}
        close(model)
    return described


def _stage(
    rows: Sequence[Row],
    names: Sequence[str],
    candidates: Mapping[str, Sequence[str]],
    config: EvalConfig,
    comparisons: int,
    key: str,
) -> dict[str, Any]:
    return {
        "period": [rows[0].as_of.isoformat(), rows[-1].as_of.isoformat()],
        "models": {n: evaluate_model(rows, n, config, key) for n in names},
        "comparisons": {
            candidate: {
                ref: compare(rows, candidate, ref, config, comparisons, key) for ref in references
            }
            for candidate, references in candidates.items()
        },
        "matched": {c: matched(rows, c, config) for c in candidates if c not in BASELINES},
        "stability": {c: stability(rows, c, "historical_median") for c in (MOMENTUM, *candidates)},
        "evidence": dict(sorted(Counter(r.evidence for r in rows).items())),
    }


def _view(stage: dict[str, Any], candidate: str) -> dict[str, Any]:
    return {"model": stage["models"][candidate], "comparisons": stage["comparisons"][candidate]}


def evaluate(
    dataset: Dataset,
    instruments: Sequence[str],
    config: EvalConfig,
    extra: Mapping[str, PredictorFactory] | None = None,
    final_holdout: bool = False,
    ledger_path: Path = ledger.DEFAULT_LEDGER,
    forecasts: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    """forecasts — список, куда сложить каждый прогноз и отказ с исходом."""
    extra = extra or {}
    if set(extra) & set(BASELINES):
        raise ValueError(f"имена заняты базовыми моделями: {sorted(set(extra) & set(BASELINES))}")
    factories = {**BASELINES, **extra}
    candidates: dict[str, tuple[str, ...]] = {SIMPLE_PRICE_MODEL: NAIVE_BASELINES}
    candidates.update({name: (*NAIVE_BASELINES, MOMENTUM, SIMPLE_PRICE_MODEL) for name in extra})
    comparisons = len(instruments) * len(candidates) * len(METRICS)
    if config.planned_comparisons is not None:
        if config.planned_comparisons < comparisons:
            raise ValueError(
                f"planned_comparisons {config.planned_comparisons} меньше проверок в прогоне: "
                f"{comparisons}"
            )
        comparisons = config.planned_comparisons
    names = list(factories)

    if config.context_regime is not None and config.context_regime not in dataset.series:
        raise DataError(f"context_regime: в данных нет ряда {config.context_regime}")
    samples = {i: build_samples(dataset, i, config) for i in instruments}
    splits = {i: split(samples[i].samples, config) for i in instruments}
    for instrument, parts in splits.items():
        if not parts.development:
            raise DataError(f"{instrument}: мало истории для walk-forward (min_train)")
        if final_holdout and (
            len(parts.holdout.train) < config.min_train or not parts.holdout.test
        ):
            raise DataError(f"{instrument}: пустой holdout или мало данных для его обучения")

    models = describe(factories, config.seed)
    metadata = dataset.metadata()
    identity = {
        "config": config.to_dict(),
        "models": models,
        "instruments": sorted(instruments),
        "data_sha256": metadata["sha256"],
    }
    entry = {
        "run_at": datetime.now(timezone.utc).isoformat(),
        "stage": "holdout" if final_holdout else "development",
        "config_hash": ledger.fingerprint(identity),
        "data_sha256": metadata["sha256"],
        "data_kind": metadata["kind"],
        "models": sorted(f"{n}@{m['version']}" for n, m in models.items()),
        "holdout": {
            i: [p.holdout.cutoff.isoformat(), p.holdout.test[-1].snapshot.as_of.isoformat()]
            for i, p in splits.items()
            if p.holdout.test
        },
    }
    history = ledger.read(ledger_path)
    openings = ledger.prior_openings(history, entry) if final_holdout else 0
    # запись до расчёта: прерванный прогон тоже считается открытием holdout
    ledger.append(ledger_path, entry)

    results: dict[str, Any] = {}
    for instrument in instruments:
        parts = splits[instrument]
        stages = {"development": parts.development}
        if final_holdout:
            stages["holdout"] = [parts.holdout]
        evaluated: dict[str, Any] = {}
        failures: list[dict[str, str]] = []
        probes = 0
        for stage, folds in stages.items():
            rows = run_folds(folds, factories, config.seed, config.context_regime)
            if forecasts is not None:
                forecasts.extend(record(stage, row) for row in rows)
            evaluated[stage] = _stage(
                rows,
                names,
                candidates,
                config,
                comparisons,
                f"{instrument}/{stage}",
            )
            evaluated[stage]["folds"] = len(folds)
            evaluated[stage]["simulation"] = simulate(dataset, instrument, rows, names, config)
            report = leakage.audit(dataset, instrument, factories, folds, config)
            probes += report["probes"]
            failures.extend({**f, "stage": stage} for f in report["failures"])
        verdicts = {
            candidate: {
                metric: judge(
                    metric,
                    candidate,
                    references,
                    _view(evaluated["development"], candidate),
                    _view(evaluated["holdout"], candidate) if final_holdout else None,
                    failures,
                    openings,
                    comparisons,
                    config,
                )
                for metric in METRICS
            }
            for candidate, references in candidates.items()
        }
        results[instrument] = {
            "samples": len(samples[instrument].samples),
            "excluded": samples[instrument].excluded,
            "holdout_start": parts.holdout_start.isoformat(),
            "holdout_start_derived": parts.holdout_derived,
            "stages": evaluated,
            "leakage_audit": {"passed": not failures, "probes": probes, "failures": failures},
            "verdicts": verdicts,
        }

    return {
        "run": {
            "generated_at": entry["run_at"],
            "mvlab_version": __version__,
            "contract_version": CONTRACT_VERSION,
            "python": platform.python_version(),
            "config_hash": entry["config_hash"],
        },
        "data": metadata,
        "config": config.to_dict(),
        "models": models,
        "multiplicity": {
            "comparisons_in_run": comparisons,
            "distinct_configs_on_this_data": len(
                {
                    e["config_hash"]
                    for e in [*history, entry]
                    if e["data_sha256"] == metadata["sha256"]
                }
            ),
            "prior_holdout_openings": openings,
        },
        "final_holdout_opened": final_holdout,
        "instruments": results,
    }

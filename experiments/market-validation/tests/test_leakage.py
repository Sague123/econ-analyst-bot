"""Стенд обязан ловить искусственно внесённую утечку."""

import math
import unittest
from dataclasses import replace
from datetime import datetime, timedelta
from typing import Any

from mvlab import leakage
from mvlab.config import EvalConfig
from mvlab.contracts import Forecast, Snapshot
from mvlab.data import Dataset
from mvlab.models import BASELINES
from mvlab.samples import SampleSet, build_samples
from mvlab.splits import split
from tests.helpers import (
    GlobalScaler,
    Leaky,
    Level,
    Noisy,
    Oracle,
    Spy,
    dataset,
    normal_forecast,
    run,
)

CONFIG = EvalConfig()


def statuses(report: dict[str, Any], name: str) -> set[str]:
    return {v["status"] for v in report["instruments"]["SYN-A"]["verdicts"][name].values()}


def checks(report: dict[str, Any], name: str) -> set[str]:
    audit = report["instruments"]["SYN-A"]["leakage_audit"]
    return {f["check"] for f in audit["failures"] if f["model"] == name}


class LeakageTest(unittest.TestCase):
    def test_model_peeking_at_future_is_caught(self) -> None:
        data = dataset()
        report = run(data, extra={"oracle": lambda _s: Oracle(data)})
        self.assertEqual(statuses(report, "oracle"), {"invalid_leakage"})
        self.assertIn("future_invariance", checks(report, "oracle"))
        self.assertEqual(checks(report, "price_ridge"), set())

    def test_model_peeking_at_future_volume_is_caught(self) -> None:
        priced = dataset().series["SYN-A"]
        data = Dataset([replace(o, volume=1000.0 + i % 7) for i, o in enumerate(priced)])
        before = data.sha256()

        class VolumePeek(Level):
            name = "volume_peek"

            def predict(self, snapshot: Snapshot) -> Forecast:
                later = [o for o in data.series["SYN-A"] if o.available_at > snapshot.as_of]
                return normal_forecast((later[0].volume or 0.0) * 1e-6 if later else 0.0)

        report = run(data, extra={"volume_peek": lambda _s: VolumePeek()})
        self.assertEqual(statuses(report, "volume_peek"), {"invalid_leakage"})
        self.assertIn("future_invariance", checks(report, "volume_peek"))
        self.assertEqual(checks(report, "price_ridge"), set())
        self.assertEqual(data.sha256(), before)

    def test_full_sample_scaling_is_caught(self) -> None:
        data = dataset()
        report = run(data, extra={"global_scaler": lambda _s: GlobalScaler(data)})
        self.assertEqual(statuses(report, "global_scaler"), {"invalid_leakage"})

    def test_oracle_with_private_copy_trips_skill_alarm(self) -> None:
        # Аудит такое не видит: у модели своя копия будущего. Ловит порог правдоподобия.
        data = dataset()
        private = Dataset([o for rows in data.series.values() for o in rows])
        report = run(data, extra={"oracle": lambda _s: Oracle(private)})
        self.assertEqual(statuses(report, "oracle"), {"suspect_leakage"})

    def test_series_with_false_timestamps_trips_skill_alarm(self) -> None:
        rows = dataset().series["SYN-A"]
        leak = [
            replace(o, series_id="leak", value=math.log(rows[i + 7].value / o.value))
            for i, o in enumerate(rows[:-7])
        ]
        report = run(Dataset([*rows, *leak]), extra={"context_reader": lambda _s: Leaky()})
        self.assertEqual(statuses(report, "context_reader"), {"suspect_leakage"})

    def test_leaky_pipeline_is_caught(self) -> None:
        def leaky_sampler(data: Dataset, instrument: str, config: EvalConfig) -> SampleSet:
            rows = data.series[instrument]
            mean = sum(o.value for o in rows) / len(rows)  # по всей выборке
            scaled = Dataset([replace(o, value=o.value / mean) for o in rows])
            return build_samples(scaled, instrument, config)

        data = dataset()
        # для модели на уровнях цены общий масштаб — это информация из будущего
        parts = split(leaky_sampler(data, "SYN-A", CONFIG).samples, CONFIG)

        report = leakage.audit(
            data, "SYN-A", {"level": lambda _s: Level()}, parts.development, CONFIG, leaky_sampler
        )
        self.assertFalse(report["passed"])

    def test_nondeterminism_is_reported(self) -> None:
        report = run(dataset(), extra={"noisy": lambda _s: Noisy()})
        self.assertIn("determinism", checks(report, "noisy"))

    def test_baselines_pass_and_data_is_restored(self) -> None:
        data = dataset()
        before = data.sha256()
        parts = split(build_samples(data, "SYN-A", CONFIG).samples, CONFIG)
        report = leakage.audit(
            data, "SYN-A", BASELINES, [*parts.development, parts.holdout], CONFIG
        )
        self.assertTrue(report["passed"], report["failures"])
        self.assertGreaterEqual(report["probes"], 3)
        self.assertEqual(data.sha256(), before)

    def test_engine_never_trains_on_unknown_outcomes(self) -> None:
        asked: list[datetime] = []
        taught: list[datetime] = []
        report = run(dataset(), extra={"spy": lambda _s: Spy(asked, taught)}, final_holdout=False)
        start = report["instruments"]["SYN-A"]["holdout_start"]
        self.assertFalse(report["final_holdout_opened"])
        self.assertTrue(asked)
        # без --final-holdout модель не видит ни одной даты holdout
        self.assertTrue(all(a.isoformat() < start for a in asked))
        self.assertLess((max(taught) + timedelta(days=7)).isoformat(), start)


if __name__ == "__main__":
    unittest.main()

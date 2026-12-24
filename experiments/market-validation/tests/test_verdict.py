"""Шум не должен выдаваться за доказательство; настоящий сигнал должен находиться."""

import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import Any

from mvlab.config import EvalConfig
from mvlab.ledger import prior_openings
from mvlab.verdict import bootstrap_size, judge
from tests.helpers import dataset, run


def statuses(report: dict[str, Any]) -> list[str]:
    return [v["status"] for v in report["instruments"]["SYN-A"]["verdicts"]["price_ridge"].values()]


def stage(
    skill: float = 0.1, p: float = 0.001, n: int = 100, abstain: float = 0.0
) -> dict[str, Any]:
    cell = {"skill": skill, "loss_reduction": {"p_value": p}}
    return {
        "model": {"n_effective": n, "abstain_rate": abstain},
        "comparisons": {"zero": {"mae": cell}},
    }


def decide(
    development: dict[str, Any],
    holdout: dict[str, Any] | None,
    prior: int = 0,
    failures: Any = (),
) -> str:
    result = judge("mae", "c", ["zero"], development, holdout, failures, prior, 2, EvalConfig())
    return str(result["status"])


class NoiseTest(unittest.TestCase):
    def test_noise_is_never_evidence(self) -> None:
        # СИНТЕТИКА без сигнала по построению. Большая серия — tools/calibration.py.
        for kind in ("random_walk", "vol_regimes"):
            for seed in range(5):
                report = run(dataset(kind, 2000, seed))
                with self.subTest(kind=kind, seed=seed):
                    self.assertEqual(statuses(report), ["not_proven", "not_proven"])
                    self.assertEqual(report["data"]["kind"], "synthetic")

    def test_planted_signal_is_found(self) -> None:
        report = run(dataset("momentum", 5000, 0))
        self.assertEqual(statuses(report), ["evidence_on_holdout", "evidence_on_holdout"])
        self.assertTrue(report["instruments"]["SYN-A"]["leakage_audit"]["passed"])

    def test_dev_only_is_preliminary_even_with_signal(self) -> None:
        report = run(dataset("momentum", 3500, 0), final_holdout=False)
        self.assertEqual(statuses(report), ["preliminary_dev_only"] * 2)

    def test_short_history_is_insufficient(self) -> None:
        report = run(dataset("momentum", 900, 0))
        self.assertEqual(statuses(report), ["insufficient_data"] * 2)


class RuleTest(unittest.TestCase):
    def test_each_rule(self) -> None:
        good = stage()
        self.assertEqual(decide(good, good), "evidence_on_holdout")
        self.assertEqual(decide(good, None), "preliminary_dev_only")
        self.assertEqual(decide(good, stage(p=0.04)), "not_proven")  # выше alpha/2
        self.assertEqual(decide(stage(skill=-0.01), good), "not_proven")
        self.assertEqual(decide(good, stage(n=51)), "insufficient_data")
        self.assertEqual(decide(good, stage(abstain=0.6)), "insufficient_data")
        self.assertEqual(decide(good, good, prior=1), "holdout_reused")
        self.assertEqual(decide(good, stage(skill=0.4)), "suspect_leakage")
        failure = [{"model": "zero", "check": "future_invariance"}]
        self.assertEqual(decide(good, good, failures=failure), "invalid_leakage")

    def test_bootstrap_can_reach_corrected_threshold(self) -> None:
        config = EvalConfig()
        size = bootstrap_size(config, 1000)
        self.assertLess(1 / (size + 1), config.alpha / 1000)


class LedgerTest(unittest.TestCase):
    def test_reopening_holdout_with_new_settings_is_recorded(self) -> None:
        data = dataset("momentum", 5000, 0)
        with TemporaryDirectory() as temp:
            path = Path(temp) / "ledger.jsonl"
            first = run(data, ledger_path=path)
            again = run(data, ledger_path=path)
            changed = run(data, EvalConfig(seed=8), ledger_path=path)
        self.assertEqual(first["multiplicity"]["prior_holdout_openings"], 0)
        self.assertEqual(again["multiplicity"]["prior_holdout_openings"], 0)  # точный повтор
        self.assertEqual(statuses(again), statuses(first))
        self.assertEqual(changed["multiplicity"]["prior_holdout_openings"], 1)
        self.assertEqual(changed["multiplicity"]["distinct_configs_on_this_data"], 2)
        self.assertEqual(statuses(changed), ["holdout_reused"] * 2)

    def test_local_data_counts_overlapping_windows(self) -> None:
        def entry(config: str, sha: str, start: str) -> dict[str, Any]:
            return {
                "stage": "holdout",
                "config_hash": config,
                "data_sha256": sha,
                "data_kind": "local",
                "holdout": {"BTC": [start, "2026-01-01"]},
            }

        old = [entry("a", "1", "2025-01-01")]
        # дописали историю и сдвинули границу — окно всё равно пересекается
        self.assertEqual(prior_openings(old, entry("b", "2", "2025-06-01")), 1)
        other = entry("b", "2", "2025-06-01") | {"holdout": {"ETH": ["2025-06-01", "2026-01-01"]}}
        self.assertEqual(prior_openings(old, other), 0)


if __name__ == "__main__":
    unittest.main()

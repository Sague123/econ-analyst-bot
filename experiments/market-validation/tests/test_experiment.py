"""Сравнение двух прогонов: правило решения и защита от посторонних различий. Числа придуманы."""

import copy
import json
import unittest
from collections.abc import Callable
from datetime import timedelta
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import Any

from mvlab.experiment import (
    ExperimentError,
    canonical_sha256,
    compare_runs,
    main,
    outcome,
    render,
)
from tests.helpers import T0

ROOT = Path(__file__).resolve().parents[3]
EXPERIMENT = json.loads((ROOT / "research/experiment-v2-volume.json").read_text(encoding="utf-8"))
PROTOCOL = json.loads((ROOT / "research/protocol-v2-volume.json").read_text(encoding="utf-8"))
NAME = "SYN.BTCUSDT.SPOT.1D"
N = 200
Raw = dict[str, Any]
Core = Callable[[int], float | None]


def core(error: float | None, i: int, eligible: int = 100, detail: str = "мало") -> Raw:
    if error is None:
        reasons = [{"code": "x", "detail": detail}]
        return {"abstain_reason": "x", "meta": {"eligible": eligible, "reasons": reasons}}
    target = 0.02 if i % 2 else -0.02
    point = target + (error if i % 3 else -error)
    intervals = [{"level": x, "low": point - 0.01, "high": point + 0.01} for x in (0.5, 0.8, 0.9)]
    return {"point": point, "p_up": None, "intervals": intervals, "meta": {"eligible": eligible}}


def make(side: str, errors: Core, **extra: Any) -> tuple[Raw, list[Raw]]:
    rows = []
    for i in range(N):
        moment = T0 + timedelta(days=i, hours=1)
        zero = {"point": 0.0, "p_up": 0.5, "intervals": None}
        median = {"point": 0.001, "p_up": 0.5, "intervals": None}
        rows.append(
            {
                "stage": "development",
                "instrument": NAME,
                "horizon_sessions": 1,
                "as_of": moment.isoformat(),
                "label_known_at": (moment + timedelta(hours=23)).isoformat(),
                "fold_cutoff": T0.isoformat(),
                "evidence": "synthetic",
                "regime": "trend_up/vol_low",
                "target": 0.02 if i % 2 else -0.02,
                "forecasts": {
                    "zero": zero,
                    "historical_median": median,
                    "ts_analogs": core(errors(i), i, **extra),
                },
            }
        )
    cell = {
        "name": f"{NAME}-h1",
        "instrument": NAME,
        "horizonSessions": 1,
        "datasetSha256": "d",
        "leakage_audit": {"passed": True},
        "verdicts": {"ts_analogs": {"mae": {"status": "not_proven"}}},
    }
    report = {
        "format": "econ-validation-report/1",
        "dataClass": "synthetic",
        "protocol": {"sha256": EXPERIMENT[side]["sha256"]},
        "holdout": {"start": "2024-07-01", "opened": False},
        "blockers": [],
        "forecasts": {"synthetic": {"file": "f.jsonl", "rows": N}},
        "cells": [cell],
    }
    return report, rows


def save(directory: Path, run: tuple[Raw, list[Raw]]) -> Path:
    directory.mkdir()
    (directory / "report.json").write_text(json.dumps(run[0]), encoding="utf-8")
    lines = "\n".join(json.dumps(r) for r in run[1])
    (directory / "f.jsonl").write_text(lines + "\n", encoding="utf-8")
    return directory


def result(old: tuple[Raw, list[Raw]], new: tuple[Raw, list[Raw]]) -> Raw:
    with TemporaryDirectory() as temp:
        base = Path(temp)
        return compare_runs(EXPERIMENT, PROTOCOL, save(base / "a", old), save(base / "b", new))


def decide(old: Core, new: Core) -> tuple[str, str]:
    r = result(make("baseline", old), make("candidate", new))
    return r["cells"][0]["verdict"]["code"], r["outcome"]["code"]


class DecisionTest(unittest.TestCase):
    def test_better_than_v1_and_every_baseline(self) -> None:
        got = decide(lambda _i: 0.01, lambda _i: 0.005)
        self.assertEqual(got, ("better_on_validation", "candidate_for_holdout"))

    def test_better_than_v1_but_not_than_baselines(self) -> None:
        got = decide(lambda _i: 0.05, lambda _i: 0.04)
        self.assertEqual(got, ("not_confirmed", "not_confirmed"))

    def test_same_forecasts_prove_nothing(self) -> None:
        self.assertEqual(decide(lambda _i: 0.01, lambda _i: 0.01)[0], "not_confirmed")

    def test_worse_than_v1(self) -> None:
        self.assertEqual(decide(lambda _i: 0.005, lambda _i: 0.01), ("worse", "worse"))

    def test_too_many_refusals_beats_good_accuracy(self) -> None:
        got = decide(lambda _i: 0.01, lambda i: 0.005 if i % 3 == 0 else None)
        self.assertEqual(got, ("insufficient_data", "insufficient_data"))

    def test_few_common_dates(self) -> None:
        got = decide(lambda i: 0.01 if i < 40 else None, lambda _i: 0.005)
        self.assertEqual(got[0], "insufficient_data")

    def test_leak_in_v2_stops_everything(self) -> None:
        new = make("candidate", lambda _i: 0.005)
        new[0]["cells"][0]["leakage_audit"]["passed"] = False
        r = result(make("baseline", lambda _i: 0.01), new)
        self.assertEqual(r["outcome"]["code"], "check_data")

    def test_outcome_rule(self) -> None:
        self.assertEqual(outcome(["better_on_validation", "worse"]), "worse")
        self.assertEqual(outcome(["insufficient_data", "not_confirmed"]), "not_confirmed")
        self.assertEqual(outcome(["insufficient_data"] * 6), "insufficient_data")
        got = outcome(["better_on_validation", "insufficient_data"])
        self.assertEqual(got, "candidate_for_holdout")
        self.assertEqual(outcome([]), "insufficient_data")


class CommonPointsTest(unittest.TestCase):
    def test_intersection_and_one_sided_points(self) -> None:
        old = make("baseline", lambda i: 0.01 if i < 150 else None)
        new = make("candidate", lambda i: 0.004 if i >= 50 else None)
        cell = result(old, new)["cells"][0]
        self.assertEqual(cell["common"]["n"], 100)
        self.assertEqual((cell["onlyOne"]["v1"]["n"], cell["onlyOne"]["v2"]["n"]), (50, 50))
        self.assertAlmostEqual(cell["matched"]["models"]["v1"]["mae"], 0.01)
        self.assertAlmostEqual(cell["matched"]["models"]["v2"]["mae"], 0.004)
        self.assertAlmostEqual(cell["v2VsV1"]["mae"]["skill"], 0.6)
        self.assertEqual(cell["v2"]["answeredShare"], 0.75)
        self.assertEqual(cell["v2"]["refusals"], {"x": 50})
        self.assertAlmostEqual(cell["v2"]["direction"], 1.0)
        self.assertEqual(cell["v1"]["n_effective"], 150)

    def test_missing_volume_is_counted(self) -> None:
        old = make("baseline", lambda _i: 0.01)
        new = make(
            "candidate",
            lambda i: None if i < 7 else 0.01,
            eligible=90,
            detail="volume_ratio:20 (missing_volume)",
        )
        volume = result(old, new)["cells"][0]["volume"]
        self.assertEqual(volume["pointsWithoutVolume"], 7)
        self.assertAlmostEqual(volume["maxEpisodesLostShare"], 0.1)

    def test_all_refused_has_no_numbers(self) -> None:
        r = result(make("baseline", lambda _i: 0.01), make("candidate", lambda _i: None))
        cell = r["cells"][0]
        self.assertEqual(cell["common"]["n"], 0)
        self.assertEqual(cell["v2VsV1"], {"n": 0})
        self.assertIsNone(cell["directionChange"])
        self.assertIn("| BTC, 1 | — | — | — | — | — | 0 |", render(r))


class SameConditionsTest(unittest.TestCase):
    def refuse(self, message: str, change: Callable[[Raw, list[Raw]], object]) -> None:
        new = copy.deepcopy(make("candidate", lambda _i: 0.01))
        change(*new)
        with self.assertRaisesRegex(ExperimentError, message):
            result(make("baseline", lambda _i: 0.01), new)

    def test_only_the_core_may_differ(self) -> None:
        self.refuse("target", lambda _r, rows: rows[5].update(target=0.5))
        self.refuse("базовых", lambda _r, rows: rows[5]["forecasts"]["zero"].update(point=0.1))
        self.refuse("разных данных", lambda r, _: r["cells"][0].update(datasetSha256="e"))
        self.refuse("не по протоколу", lambda r, _: r["protocol"].update(sha256="e"))
        self.refuse("holdout открыт", lambda r, _: r["holdout"].update(opened=True))
        self.refuse(
            "вне периода", lambda _r, rows: rows[-1].update(as_of="2024-07-01T01:00:00+00:00")
        )
        self.refuse("строк", lambda _r, rows: rows.pop())
        self.refuse("blockers", lambda r, _: r["blockers"].append({}))

    def test_protocol_edited_after_registration(self) -> None:
        edited = copy.deepcopy(PROTOCOL)
        edited["core"]["analogs"]["maxDistance"] = 2
        with self.assertRaisesRegex(ExperimentError, "после регистрации"):
            compare_runs(EXPERIMENT, edited, Path("нет"), Path("нет"))
        self.assertEqual(canonical_sha256(PROTOCOL), EXPERIMENT["candidate"]["sha256"])

    def test_command_writes_same_files_and_keeps_inputs(self) -> None:
        with TemporaryDirectory() as temp:
            base = Path(temp)
            old = save(base / "a", make("baseline", lambda _i: 0.01))
            new = save(base / "b", make("candidate", lambda _i: 0.005))
            before = (old / "report.json").read_bytes()
            args = ["--experiment", str(ROOT / "research/experiment-v2-volume.json")]
            args += ["--protocol", str(ROOT / "research/protocol-v2-volume.json")]
            args += ["--v1", str(old), "--v2", str(new), "--out", str(base / "out")]
            self.assertEqual(main(args), 0)
            first = (base / "out/comparison.json").read_bytes()
            self.assertEqual(main(args), 0)
            self.assertEqual((base / "out/comparison.json").read_bytes(), first)
            self.assertEqual((old / "report.json").read_bytes(), before)
            self.assertIn("придуманы", (base / "out/comparison.md").read_text(encoding="utf-8"))
            self.assertNotIn(b"p_up", first)
            args[args.index("--v1") + 1] = str(base / "нет")
            self.assertEqual(main(args), 1)


if __name__ == "__main__":
    unittest.main()

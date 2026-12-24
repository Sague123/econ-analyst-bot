"""Горизонт в сессиях, эффективная выборка, происхождение данных и учебная симуляция."""

import math
import unittest
from collections.abc import Mapping
from dataclasses import replace
from datetime import datetime, timedelta

from mvlab import stats
from mvlab.config import EvalConfig
from mvlab.contracts import Forecast, LeakageError, Observation
from mvlab.data import DataError, Dataset, evidence
from mvlab.engine import Row
from mvlab.metrics import effective_n
from mvlab.regimes import context_label
from mvlab.samples import build_samples
from mvlab.simulate import simulate
from mvlab.splits import assert_no_overlap, split, training_set
from tests.helpers import T0, dataset, obs, run

FIVE = EvalConfig(horizon_sessions=5, embargo_days=7)


def weekdays(count: int, holidays: tuple[int, ...] = ()) -> list[int]:
    """Номера дней от T0 (среда) без выходных и праздников."""
    days = (d for d in range(count * 2) if (T0 + timedelta(days=d)).weekday() < 5)
    return [d for d in days if d not in holidays][:count]


def at(day: float) -> datetime:
    return T0 + timedelta(days=day)


def exchange(count: int, holidays: tuple[int, ...] = (), missing: tuple[int, ...] = ()) -> Dataset:
    days = weekdays(count, holidays)
    rows = [obs(d, 100.0 + i) for i, d in enumerate(days) if d not in missing]
    return Dataset(rows, {"SYN-A": [at(d) for d in weekdays(count + 40, holidays)]})


class SessionHorizonTest(unittest.TestCase):
    def test_horizon_counts_sessions_not_days(self) -> None:
        holiday = 12  # понедельник: горизонт через него длиннее в днях, но не в сессиях
        data = exchange(120, holidays=(holiday,))
        closes = {o.observed_at: o.value for o in data.series["SYN-A"]}
        calendar = data.sessions["SYN-A"]
        samples = build_samples(data, "SYN-A", FIVE).samples
        self.assertGreater(len(samples), 100)
        for s in samples:
            base = s.snapshot.history[-1].observed_at
            end = calendar[calendar.index(base) + 5]
            self.assertEqual(s.outcome_at, end)
            self.assertAlmostEqual(s.target, math.log(closes[end] / closes[base]))

    def test_missing_target_session_is_excluded_not_replaced(self) -> None:
        result = build_samples(exchange(60, missing=(28,)), "SYN-A", FIVE)
        self.assertEqual(result.excluded["missing_at_horizon"], 1)
        self.assertNotIn(at(28), {s.outcome_at for s in result.samples})

    def test_sessions_file_is_required(self) -> None:
        with self.assertRaisesRegex(DataError, "horizon_sessions"):
            build_samples(dataset(days=200), "SYN-A", FIVE)

    def test_purge_and_embargo_for_every_horizon(self) -> None:
        data = exchange(500)
        for horizon in (1, 5, 20):
            config = EvalConfig(
                horizon_sessions=horizon, embargo_days=3, min_train=60, block_days=60
            )
            samples = build_samples(data, "SYN-A", config).samples
            parts = split(samples, config)
            self.assertTrue(parts.development)
            for fold in (*parts.development, parts.holdout):
                first = min(s.snapshot.as_of for s in fold.test)
                for s in fold.train:
                    self.assertLessEqual(s.label_known_at + timedelta(days=3), first)
                    assert s.outcome_at is not None
                    self.assertLessEqual(s.outcome_at + timedelta(days=3), first)
            cutoff = samples[200].snapshot.as_of
            train = training_set(samples, cutoff, config)
            with self.assertRaises(LeakageError):
                assert_no_overlap([*train, samples[199]], cutoff, config)

    def test_effective_n_counts_disjoint_windows(self) -> None:
        samples = build_samples(exchange(120), "SYN-A", FIVE).samples
        rows = [
            Row(
                "SYN-A",
                s.snapshot.as_of,
                s.target,
                "r",
                {},
                base_at=s.snapshot.history[-1].observed_at,
                outcome_at=s.outcome_at,
            )
            for s in samples
        ]
        self.assertEqual(effective_n(rows, FIVE), math.ceil(len(rows) / 5))

    def test_single_session_windows_do_not_overlap(self) -> None:
        windows = [(at(d), at(d + 1)) for d in range(30)]
        self.assertEqual(stats.non_overlapping_windows(windows), 30)

    def test_block_must_cover_horizon(self) -> None:
        with self.assertRaisesRegex(ValueError, "block_days"):
            EvalConfig(horizon_sessions=21, block_days=28)

    def test_planned_family_is_not_smaller_than_the_run(self) -> None:
        with self.assertRaisesRegex(ValueError, "planned_comparisons"):
            run(dataset(days=700), EvalConfig(planned_comparisons=1), final_holdout=False)
        wide = run(dataset(days=700), EvalConfig(planned_comparisons=24), final_holdout=False)
        verdict = wide["instruments"]["SYN-A"]["verdicts"]["price_ridge"]["mae"]
        self.assertAlmostEqual(verdict["p_threshold"], 0.05 / 24)


class EvidenceTest(unittest.TestCase):
    def test_worst_grade_wins_and_unmarked_source_is_reconstructed(self) -> None:
        self.assertEqual(evidence(["a:recorded", "b:recorded"]), "recorded")
        self.assertEqual(evidence(["a:recorded", "a:reconstructed"]), "reconstructed")
        self.assertEqual(evidence(["binance"]), "reconstructed")
        self.assertEqual(evidence(["synthetic_x:recorded", "a:recorded"]), "synthetic")

    def test_sample_grade_covers_history_and_outcome(self) -> None:
        def row(day: int) -> Observation:
            source = "x:recorded" if day >= 100 else "x:reconstructed"
            return replace(obs(day, 100.0 + day), source=source)

        config = EvalConfig(history_limit=70)
        samples = build_samples(Dataset(row(d) for d in range(250)), "SYN-A", config).samples
        for s in samples:
            oldest = s.snapshot.history[0].observed_at
            expected = "recorded" if oldest >= at(100) else "reconstructed"
            self.assertEqual(s.evidence, expected)


class ContextRegimeTest(unittest.TestCase):
    def test_label_uses_only_known_values(self) -> None:
        prices = [obs(d, 100.0) for d in range(100)]
        # Ряд растёт до дня 60 и падает дальше; каждое значение выходит через сутки.
        rate = [obs(d, 60.0 - abs(60 - d), "RATE", available=d + 1) for d in range(100)]
        samples = build_samples(Dataset([*prices, *rate]), "SYN-A", EvalConfig()).samples
        labels = {s.snapshot.as_of: context_label(s.snapshot, "RATE") for s in samples}
        self.assertEqual(labels[at(15)], "unknown")
        self.assertEqual(labels[at(61)], "rising")  # пик уже был, но растущее окно ещё длиннее
        self.assertEqual(labels[at(71)], "flat")
        self.assertEqual(labels[at(72)], "falling")
        self.assertIsNone(context_label(samples[0].snapshot, None))


class SimulationTest(unittest.TestCase):
    CONFIG = EvalConfig(horizon_sessions=1, fee_bps=10.0, slippage_bps=0.0)

    def setup(self, prices: list[float], points: Mapping[int, float | None]) -> dict[str, float]:
        data = Dataset(
            [obs(d, p) for d, p in enumerate(prices)],
            {"SYN-A": [at(d) for d in range(len(prices))]},
        )
        rows = [
            Row(
                "SYN-A",
                at(d),
                0.0,
                "r",
                {"m": Forecast.abstain("x") if point is None else Forecast(point, None)},
                base_at=at(d),
                outcome_at=at(d + 1),
            )
            for d, point in points.items()
        ]
        result = simulate(data, "SYN-A", rows, ["m"], self.CONFIG)
        assert result is not None
        cell: dict[str, float] = result["strategies"]["m"]
        return cell

    def test_trade_happens_one_session_after_the_signal(self) -> None:
        # Сигнал на закрытии дня 0. Рост дня 1 уже не поймать, достаётся только день 2.
        points = {0: 0.05, 1: None, 2: None, 3: None}
        cell = self.setup([100, 200, 220, 220, 220], points)
        self.assertAlmostEqual(cell["total_return"], 0.999 * 1.1 * 0.999 - 1)
        self.assertEqual(cell["trades"], 2)
        self.assertAlmostEqual(cell["costs_paid"], 0.002)

    def test_forecast_below_costs_and_abstention_do_not_trade(self) -> None:
        cell = self.setup([100, 110, 120, 130, 140], {0: 0.0019, 1: None, 2: 0.0, 3: -0.5})
        self.assertEqual((cell["total_return"], cell["trades"]), (0.0, 0))

    def test_no_costs_no_simulation(self) -> None:
        self.assertIsNone(simulate(dataset(days=100), "SYN-A", [], ["m"], EvalConfig()))


if __name__ == "__main__":
    unittest.main()

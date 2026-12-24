import math
import random
import unittest
from datetime import timedelta

from mvlab import stats
from mvlab.config import EvalConfig
from mvlab.contracts import Forecast, Interval, RawFrequency
from mvlab.engine import Row
from mvlab.features import price_features
from mvlab.metrics import calibration, evaluate_model
from mvlab.models import HistoricalMedian, PriceRidge, SignMomentum, ZeroChange, quantile, solve
from mvlab.samples import build_samples
from mvlab.verdict import compare, judge
from tests.helpers import T0, dataset


def forecast(point: float, p_up: float, half: float) -> Forecast:
    return Forecast(point, p_up, tuple(Interval(x, -half, half) for x in (0.5, 0.8, 0.9)))


class ModelTest(unittest.TestCase):
    def setUp(self) -> None:
        self.samples = build_samples(dataset("momentum", 700), "SYN-A", EvalConfig()).samples

    def test_fit_uses_training_part_only(self) -> None:
        train = self.samples[:300]
        model = HistoricalMedian()
        model.fit(train)
        ordered = sorted(e.target for e in train)
        prediction = model.predict(self.samples[500].snapshot)
        self.assertEqual(prediction.point, (ordered[149] + ordered[150]) / 2)
        self.assertEqual(prediction.p_up, (sum(y > 0 for y in ordered) + 1) / 302)

    def test_ridge_scales_on_training_part(self) -> None:
        train = self.samples[:300]
        model = PriceRidge()
        model.fit(train)
        rows = [f for e in train if (f := price_features(e.snapshot.history))]
        self.assertAlmostEqual(model._mean[0], sum(r[0] for r in rows) / len(rows))

    def test_ridge_abstains_without_history_or_out_of_range(self) -> None:
        model = PriceRidge()
        model.fit(self.samples[100:400])
        self.assertEqual(
            model.predict(self.samples[10].snapshot).abstain_reason, "insufficient_history"
        )
        strict = PriceRidge(max_z=0.01)
        strict.fit(self.samples[100:400])
        self.assertEqual(
            strict.predict(self.samples[500].snapshot).abstain_reason, "out_of_distribution"
        )

    def test_zero_change(self) -> None:
        model = ZeroChange()
        model.fit(self.samples[:100])
        prediction = model.predict(self.samples[200].snapshot)
        self.assertEqual((prediction.point, prediction.p_up), (0.0, 0.5))

    def test_momentum_uses_the_side_the_market_is_on(self) -> None:
        train = self.samples[:400]
        model = SignMomentum()
        model.fit(train)
        for sample in (self.samples[450], self.samples[520], self.samples[600]):
            features = price_features(sample.snapshot.history)
            assert features is not None
            same = sorted(
                e.target
                for e in train
                if (f := price_features(e.snapshot.history)) and (f[2] > 0) == (features[2] > 0)
            )
            self.assertEqual(model.predict(sample.snapshot).point, quantile(same, 0.5))

    def test_quantile_and_solver(self) -> None:
        self.assertEqual(quantile([0.0, 1.0, 2.0, 3.0], 0.5), 1.5)
        x = solve([[2.0, 1.0], [1.0, 3.0]], [3.0, 5.0])
        self.assertAlmostEqual(x[0], 0.8)
        self.assertAlmostEqual(x[1], 1.4)

    def test_forecast_is_validated(self) -> None:
        with self.assertRaises(ValueError):
            Forecast(0.0, 1.5)
        with self.assertRaises(ValueError):
            Forecast(None, None)  # пустой прогноз — это отказ, и у него есть причина
        with self.assertRaises(ValueError):
            Forecast(0.0, None, (Interval(0.8, -1.0, 1.0),))  # не все уровни
        with self.assertRaises(ValueError):
            RawFrequency(0.5, 0)
        with self.assertRaises(ValueError):
            Forecast(0.0, None, abstain_reason="x")


class MetricTest(unittest.TestCase):
    def test_hand_computed_values(self) -> None:
        targets = [0.02, -0.04, 0.10]
        rows = [
            Row("SYN-A", T0 + timedelta(days=8 * i), y, "r", {"m": forecast(0.0, 0.7, 0.05)})
            for i, y in enumerate(targets)
        ]
        rows.append(
            Row("SYN-A", T0 + timedelta(days=30), 0.0, "r", {"m": Forecast.abstain("почему")})
        )
        result = evaluate_model(rows, "m", EvalConfig(), "k")
        self.assertAlmostEqual(result["mae"], (0.02 + 0.04 + 0.10) / 3)
        self.assertAlmostEqual(result["brier"], (0.09 + 0.49 + 0.09) / 3)
        self.assertAlmostEqual(result["coverage"]["0.8"]["mean"], 2 / 3)
        self.assertAlmostEqual(result["abstain_rate"], 0.25)
        self.assertEqual(result["abstain_reasons"], {"почему": 1})
        self.assertEqual(result["n_effective"], 3)
        self.assertTrue(result["regimes"]["r"]["sparse"])

    def test_forecast_without_probability(self) -> None:
        """Точка, интервалы и знак оцениваются; сырая частота в Brier и калибровку не попадает."""
        intervals = tuple(Interval(x, -0.05, 0.05) for x in (0.5, 0.8, 0.9))
        targets = [0.02, -0.04, 0.10, 0.01]
        rows = [
            Row(
                "SYN-A",
                T0 + timedelta(days=8 * i),
                y,
                "r",
                {
                    "raw": Forecast(0.01, None, intervals, raw_frequency=RawFrequency(0.6, 25)),
                    "old": Forecast(0.01, 0.6, intervals),
                    "point": Forecast(0.01, None),
                },
            )
            for i, y in enumerate(targets)
        ]
        config = EvalConfig()
        raw, old, point = (evaluate_model(rows, m, config, "k") for m in ("raw", "old", "point"))
        self.assertAlmostEqual(raw["direction"], 0.75)
        self.assertEqual(raw["mae"], old["mae"])
        self.assertEqual(raw["coverage"]["0.8"]["mean"], 0.75)
        self.assertNotIn("brier", raw)
        self.assertNotIn("calibration", raw)
        self.assertEqual(raw["raw_frequency"]["min_sample"], 25)
        self.assertIn("brier", old)
        self.assertNotIn("coverage", point)
        cell = compare(rows, "raw", "old", config, 2, "k")
        self.assertIn("mae", cell)
        self.assertNotIn("brier", cell)
        view = {"model": raw, "comparisons": {"old": cell}}
        self.assertEqual(
            judge("brier", "raw", ("old",), view, None, [], 0, 2, config)["status"],
            "not_applicable",
        )

    def test_zero_forecast_has_no_direction(self) -> None:
        self.assertIsNone(Forecast(0.0, 0.7).direction)
        self.assertEqual(Forecast(None, 0.3).direction, -1)
        self.assertIsNone(Forecast(None, 0.5).direction)

    def test_calibration(self) -> None:
        table = calibration([(0.75, True), (0.75, True), (0.75, False), (1.0, True)], 10)
        self.assertEqual([b["n"] for b in table["bins"]], [3, 1])
        self.assertAlmostEqual(table["ece"], (3 * abs(0.75 - 2 / 3)) / 4)


class OverlapTest(unittest.TestCase):
    def test_effective_sample_size(self) -> None:
        days = [T0 + timedelta(days=i) for i in range(70)]
        self.assertEqual(stats.non_overlapping(days, 7), 10)
        self.assertEqual(stats.block_length(days, 28), 28)

    def test_bootstrap_is_reproducible(self) -> None:
        a = stats.bootstrap_means([1.0, 2.0, 3.0, 4.0], 2, 50, stats.seeded(7, "k"))
        b = stats.bootstrap_means([1.0, 2.0, 3.0, 4.0], 2, 50, stats.seeded(7, "k"))
        self.assertEqual(a, b)
        self.assertNotEqual(
            a, stats.bootstrap_means([1.0, 2.0, 3.0, 4.0], 2, 50, stats.seeded(8, "k"))
        )

    def test_blocks_widen_uncertainty_for_overlapping_outcomes(self) -> None:
        rng = random.Random(1)
        daily = [rng.gauss(0, 1) for _ in range(706)]
        weekly = [sum(daily[i : i + 7]) / math.sqrt(7) for i in range(700)]
        days = [T0 + timedelta(days=i) for i in range(700)]
        naive = stats.estimate_mean(weekly, days, 1, 2000, stats.seeded(1, "a"))
        blocked = stats.estimate_mean(weekly, days, 28, 2000, stats.seeded(1, "a"))
        self.assertGreater(blocked.ci_high - blocked.ci_low, 1.8 * (naive.ci_high - naive.ci_low))


if __name__ == "__main__":
    unittest.main()

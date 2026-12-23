import math
import unittest
from datetime import timedelta
from pathlib import Path
from tempfile import TemporaryDirectory

from mvlab import synthetic
from mvlab.config import EvalConfig
from mvlab.contracts import LeakageError, Snapshot
from mvlab.data import DataError, Dataset, PointInTimeView, parse_instant, read_csv, write_csv
from mvlab.samples import build_samples
from mvlab.splits import assert_no_overlap, split
from tests.helpers import T0, dataset, obs

HEADER = "series_id,observed_at,available_at,value,source\n"


class DataTest(unittest.TestCase):
    def test_timezone_is_required(self) -> None:
        self.assertEqual(parse_instant("2020-01-01T02:00:00+02:00"), T0)
        self.assertEqual(parse_instant("2020-01-01T00:00:00Z"), T0)
        with self.assertRaises(DataError):
            parse_instant("2020-01-01 00:00:00")

    def test_value_known_before_it_happened_is_rejected(self) -> None:
        with self.assertRaises(LeakageError):
            obs(5, 1.0, available=4)

    def test_bad_file_is_reported_with_line(self) -> None:
        with TemporaryDirectory() as temp:
            path = Path(temp) / "x.csv"
            path.write_text(
                HEADER + "a,2020-01-02T00:00:00Z,2020-01-01T00:00:00Z,1,s\n", encoding="utf-8"
            )
            with self.assertRaisesRegex(DataError, "строка 2"):
                read_csv([path])
            path.write_text("series_id,value\n", encoding="utf-8")
            with self.assertRaisesRegex(DataError, "нет колонок"):
                read_csv([path])

    def test_duplicates_are_rejected(self) -> None:
        with self.assertRaisesRegex(DataError, "дубль"):
            Dataset([obs(1, 1.0), obs(1, 2.0)])

    def test_hash_ignores_windows_line_endings_and_bom(self) -> None:
        with TemporaryDirectory() as temp:
            unix, windows = Path(temp) / "u.csv", Path(temp) / "w.csv"
            write_csv(unix, synthetic.generate("random_walk", 20, 1))
            text = unix.read_bytes().replace(b"\r\n", b"\n")
            unix.write_bytes(text)
            windows.write_bytes(b"\xef\xbb\xbf" + text.replace(b"\n", b"\r\n"))
            self.assertEqual(read_csv([unix]).sha256(), read_csv([windows]).sha256())
            self.assertEqual(read_csv([unix]).metadata()["kind"], "synthetic")

    def test_revision_is_visible_only_after_publication(self) -> None:
        view = PointInTimeView([obs(1, 10.0), obs(2, 11.0), obs(1, 12.0, available=5, revision=1)])
        view.advance(T0 + timedelta(days=3))
        self.assertEqual([o.value for o in view.tail(10)], [10.0, 11.0])
        view.advance(T0 + timedelta(days=5))
        self.assertEqual([o.value for o in view.tail(10)], [12.0, 11.0])


class SampleTest(unittest.TestCase):
    def test_snapshot_refuses_future(self) -> None:
        with self.assertRaises(LeakageError):
            Snapshot("SYN-A", T0 + timedelta(days=1), (obs(2, 1.0),))
        with self.assertRaises(LeakageError):
            Snapshot("SYN-A", T0 + timedelta(days=1), (obs(1, 1.0),), {"c": (obs(2, 1.0, "c"),)})

    def test_target_is_seven_day_log_return(self) -> None:
        data = Dataset([obs(d, 100.0 + d) for d in range(20)])
        samples = build_samples(data, "SYN-A", EvalConfig()).samples
        first = samples[0]
        self.assertEqual(first.snapshot.as_of, T0)
        self.assertAlmostEqual(first.target, math.log(107.0 / 100.0))
        self.assertEqual(first.label_known_at, T0 + timedelta(days=7))
        self.assertEqual(len(samples), 13)  # у последних семи дней исход ещё неизвестен

    def test_late_revision_does_not_rewrite_outcome(self) -> None:
        rows = [obs(d, 100.0 + d) for d in range(20)]
        rows.append(obs(7, 500.0, available=15, revision=1))
        first = build_samples(Dataset(rows), "SYN-A", EvalConfig()).samples[0]
        self.assertAlmostEqual(first.target, math.log(107.0 / 100.0))

    def test_no_fictitious_weekend_origins(self) -> None:
        data = Dataset(synthetic.generate("random_walk", 70, 1, weekdays_only=True))
        samples = build_samples(data, "SYN-A", EvalConfig()).samples
        bases = [s.snapshot.history[-1].observed_at for s in samples]
        self.assertEqual(len(bases), len(set(bases)))
        self.assertTrue(all(b.weekday() < 5 for b in bases))
        for sample in samples:  # исход — последняя сессия не позже конца горизонта
            known = sample.label_known_at - sample.snapshot.as_of
            self.assertEqual(known, timedelta(days=7))

    def test_non_positive_price_is_excluded_not_guessed(self) -> None:
        rows = [obs(d, -5.0 if d == 10 else 100.0) for d in range(30)]
        result = build_samples(Dataset(rows), "SYN-A", EvalConfig())
        self.assertGreater(result.excluded["non_positive_value"], 0)

    def test_old_non_positive_price_does_not_drop_later_origins(self) -> None:
        rows = [obs(d, -5.0 if d == 10 else 100.0) for d in range(200)]
        result = build_samples(Dataset(rows), "SYN-A", EvalConfig())
        self.assertLess(result.excluded["non_positive_value"], 70)
        self.assertGreater(result.samples[-1].snapshot.as_of, T0 + timedelta(days=150))

    def test_holdout_start_is_normalised_to_utc(self) -> None:
        moment = EvalConfig(holdout_start="2020-01-01T02:00:00+02:00").holdout_moment()
        assert moment is not None
        self.assertEqual(moment.isoformat(), T0.isoformat())

    def test_context_is_point_in_time(self) -> None:
        rows = [obs(d, 100.0) for d in range(20)]
        rows += [obs(d, -1.0, "rate", available=d + 3) for d in range(20)]
        for sample in build_samples(Dataset(rows), "SYN-A", EvalConfig()).samples:
            for item in sample.snapshot.context["rate"]:
                self.assertLessEqual(item.available_at, sample.snapshot.as_of)


class SplitTest(unittest.TestCase):
    def setUp(self) -> None:
        self.config = EvalConfig()
        self.samples = build_samples(dataset(days=900), "SYN-A", self.config).samples
        self.split = split(self.samples, self.config)

    def test_purge_and_embargo(self) -> None:
        self.assertGreater(len(self.split.development), 3)
        for fold in (*self.split.development, self.split.holdout):
            limit = fold.cutoff - timedelta(days=7)
            self.assertTrue(all(s.label_known_at <= limit for s in fold.train))
            self.assertEqual(max(s.label_known_at for s in fold.train), limit)  # ничего лишнего
            self.assertTrue(all(s.snapshot.as_of >= fold.cutoff for s in fold.test))

    def test_development_never_sees_holdout_prices(self) -> None:
        start = self.split.holdout_start
        for fold in self.split.development:
            self.assertTrue(all(s.label_known_at <= start for s in fold.test))
        self.assertEqual(self.split.holdout.cutoff, start)
        self.assertTrue(self.split.holdout_derived)

    def test_explicit_holdout_and_rolling_window(self) -> None:
        config = EvalConfig(holdout_start="2020-01-01", train_window_days=365)
        parts = split(self.samples, config)
        self.assertFalse(parts.holdout_derived)
        first_allowed = parts.holdout.cutoff - timedelta(days=372)
        self.assertGreaterEqual(parts.holdout.train[0].snapshot.as_of, first_allowed)

    def test_guard_catches_overlapping_label(self) -> None:
        cutoff = self.samples[100].snapshot.as_of
        with self.assertRaises(LeakageError):
            assert_no_overlap([self.samples[95]], cutoff, self.config)

    def test_block_shorter_than_horizon_is_rejected(self) -> None:
        with self.assertRaises(ValueError):
            EvalConfig(block_days=3)


if __name__ == "__main__":
    unittest.main()

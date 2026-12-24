"""Отзывы значений, сессии календаря и журнал прогнозов. Данные СИНТЕТИЧЕСКИЕ."""

import math
import unittest
from datetime import datetime, timedelta
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import Any

from mvlab.config import EvalConfig
from mvlab.contracts import Forecast, LeakageError, Snapshot, Version, Withdrawal
from mvlab.data import DataError, Dataset, PointInTimeView, read_csv
from mvlab.engine import Row
from mvlab.external import ExternalError, decode_forecast, encode
from mvlab.forecasts import record
from mvlab.samples import build_samples
from tests.helpers import T0, obs

CONFIG = EvalConfig()


def gone(day: float, available: float, revision: int = 1) -> Withdrawal:
    return Withdrawal(
        "SYN-A",
        T0 + timedelta(days=day),
        T0 + timedelta(days=available),
        "SYNTHETIC-TEST",
        revision,
    )


def closes(days: int, skip: tuple[int, ...] = ()) -> dict[str, list[datetime]]:
    return {"SYN-A": [T0 + timedelta(days=d) for d in range(days) if d not in skip]}


class WithdrawalTest(unittest.TestCase):
    def test_value_withdrawal_restore(self) -> None:
        rows = [obs(1, 10.0), obs(2, 11.0), obs(1, 12.0, available=6, revision=2)]
        view = PointInTimeView(rows, [gone(1, 4)])
        seen = []
        for day in (3, 5, 7):
            view.advance(T0 + timedelta(days=day))
            seen.append(([o.value for o in view.tail(10)], len(view.vintages())))
        # значение, пропуск, новое значение; прежние версии остаются в vintages
        self.assertEqual(seen, [([10.0, 11.0], 0), ([11.0], 2), ([12.0, 11.0], 2)])

    def test_file_names_withdrawal_and_still_rejects_blank_value(self) -> None:
        header = "series_id,observed_at,available_at,value,volume,source,revision\n"
        first = "a,2020-01-01T00:00:00Z,2020-01-01T00:00:00Z,1,,SYNTHETIC,0\n"
        second = "a,2020-01-01T00:00:00Z,2020-01-02T00:00:00Z,{},,SYNTHETIC,1\n"
        with TemporaryDirectory() as temp:
            path = Path(temp) / "x.csv"
            path.write_text(header + first + second.format("withdrawn"), encoding="utf-8")
            data = read_csv([path])
            self.assertEqual(len(data.withdrawals["a"]), 1)
            self.assertEqual(data.metadata()["series"]["a"]["withdrawals"], 1)
            path.write_text(header + first, encoding="utf-8")
            self.assertNotEqual(read_csv([path]).sha256(), data.sha256())
            path.write_text(header + first + second.format(""), encoding="utf-8")
            with self.assertRaisesRegex(DataError, "строка 3"):
                read_csv([path])

    def test_withdrawn_price_is_not_an_outcome(self) -> None:
        rows: list[Version] = [obs(d, 100.0 + d) for d in range(20)]
        plain = build_samples(Dataset(rows), "SYN-A", CONFIG)
        self.assertNotIn("withdrawn_at_horizon", plain.excluded)
        # отозвано в тот же миг, что и опубликовано: к моменту исхода значения нет
        result = build_samples(Dataset([*rows, gone(10, 10)]), "SYN-A", CONFIG)
        self.assertEqual(result.excluded["withdrawn_at_horizon"], 1)
        # база точки 5 отозвана до того, как исход стал известен
        result = build_samples(Dataset([*rows, gone(5, 8)]), "SYN-A", CONFIG)
        self.assertEqual(result.excluded["withdrawn_at_origin"], 1)

    def test_snapshot_refuses_future_vintage(self) -> None:
        with self.assertRaises(LeakageError):
            Snapshot("SYN-A", T0 + timedelta(days=3), (obs(1, 1.0),), {}, (gone(1, 4),))

    def test_wire_format(self) -> None:
        self.assertIsNone(encode(gone(1, 4))["value"])
        self.assertEqual(encode(obs(1, 0.0))["value"], 0.0)


class SessionsTest(unittest.TestCase):
    def test_missing_session_is_excluded_not_replaced(self) -> None:
        rows = [obs(d, 100.0 + d) for d in range(30) if d != 12]
        loose = build_samples(Dataset(rows), "SYN-A", CONFIG)
        strict = build_samples(Dataset(rows, closes(40)), "SYN-A", CONFIG)
        origin = T0 + timedelta(days=5)
        by_day = {s.snapshot.as_of: s.target for s in loose.samples}
        self.assertAlmostEqual(by_day[origin], math.log(111 / 105))  # без календаря — 6 дней
        self.assertNotIn(origin, {s.snapshot.as_of for s in strict.samples})
        self.assertEqual(strict.excluded["missing_at_horizon"], 1)

    def test_holiday_uses_previous_session(self) -> None:
        rows = [obs(d, 100.0 + d) for d in range(30) if d != 12]
        result = build_samples(Dataset(rows, closes(40, skip=(12,))), "SYN-A", CONFIG)
        by_day = {s.snapshot.as_of: s.target for s in result.samples}
        self.assertAlmostEqual(by_day[T0 + timedelta(days=5)], math.log(111 / 105))
        self.assertNotIn("missing_at_horizon", result.excluded)

    def test_unpublished_last_session_is_not_an_origin(self) -> None:
        # Цена выходит через 12 часов после закрытия, отметка — ровно в закрытие: от
        # предыдущей цены до конца горизонта было бы 8 дней.
        rows = [obs(d, 100.0 + d, available=d + 0.5) for d in range(30)]
        self.assertTrue(build_samples(Dataset(rows), "SYN-A", CONFIG).samples)
        strict = build_samples(Dataset(rows, closes(40)), "SYN-A", CONFIG)
        self.assertEqual(strict.samples, [])
        self.assertGreater(strict.excluded["last_session_unavailable"], 0)
        later = build_samples(
            Dataset(rows, closes(40)), "SYN-A", EvalConfig(decision_hour_utc=13)
        ).samples
        self.assertTrue(later)

    def test_price_outside_calendar_is_an_error(self) -> None:
        with self.assertRaisesRegex(DataError, "не закрытие сессии"):
            Dataset([obs(1.5, 1.0)], closes(10))


class ForecastJournalTest(unittest.TestCase):
    def test_abstention_has_no_numbers(self) -> None:
        meta: dict[str, Any] = {"anchor_ref": "md:x:r0"}
        answer = decode_forecast({"abstain_reason": "мало данных", "meta": meta})
        self.assertTrue(answer.abstained)
        row = Row("SYN-A", T0, 0.1, "r", {"m": answer}, T0 + timedelta(days=7), T0)
        self.assertEqual(
            record("holdout", row)["forecasts"]["m"],
            {"abstain_reason": "мало данных", "meta": meta},
        )

    def test_abstention_with_numbers_is_rejected(self) -> None:
        with self.assertRaises(ExternalError):
            decode_forecast({"abstain_reason": "x", "point": 0.0})

    def test_empty_or_incomplete_answer_is_rejected(self) -> None:
        for answer in (
            {"point": None, "p_up": None, "intervals": None},
            {"point": 0.0, "intervals": None},  # забытый p_up — ошибка, а не «вероятности нет»
            {"point": 0.0, "p_up": 0.5, "intervals": [{"level": 0.8, "low": 0, "high": 1}]},
            {"point": 0.0, "p_up": None, "intervals": None, "raw_frequency": {"share": 0.5}},
        ):
            with self.subTest(answer), self.assertRaises(ExternalError):
                decode_forecast(answer)

    def test_raw_frequency_is_journaled_apart_from_probability(self) -> None:
        answer = decode_forecast(
            {
                "point": 0.01,
                "p_up": None,
                "intervals": None,
                "raw_frequency": {"share": 0.6, "n": 25},
            }
        )
        row = Row("SYN-A", T0, 0.1, "r", {"m": answer}, T0 + timedelta(days=7), T0)
        self.assertEqual(
            record("development", row)["forecasts"]["m"],
            {
                "point": 0.01,
                "p_up": None,
                "intervals": None,
                "raw_frequency": {"share": 0.6, "n": 25, "calibrated": False},
            },
        )

    def test_old_answer_is_still_accepted(self) -> None:
        levels = [{"level": x, "low": -1.0, "high": 1.0} for x in (0.5, 0.8, 0.9)]
        answer = decode_forecast({"point": 0.0, "p_up": 0.5, "intervals": levels})
        self.assertEqual((answer.p_up, len(answer.intervals)), (0.5, 3))
        self.assertIsNone(answer.raw_frequency)

    def test_meta_takes_part_in_comparison(self) -> None:
        self.assertNotEqual(Forecast.abstain("x", {"a": 1}), Forecast.abstain("x", {"a": 2}))


if __name__ == "__main__":
    unittest.main()

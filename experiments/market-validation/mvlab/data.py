"""Локальная история: чтение CSV, проверка, метаданные, состояние «как было известно»."""

from __future__ import annotations

import bisect
import csv
import hashlib
from collections import Counter
from collections.abc import Iterable, Mapping, Sequence
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from mvlab.contracts import LeakageError, Observation, Version, Withdrawal

COLUMNS = ("series_id", "observed_at", "available_at", "value", "volume", "source", "revision")
REQUIRED = ("series_id", "observed_at", "available_at", "value", "source")
SYNTHETIC_SOURCE = "SYNTHETIC"
# От худшего к лучшему. Источник без пометки считается восстановленным: доказательств у нас нет.
EVIDENCE = ("synthetic", "reconstructed", "recorded")
WITHDRAWN = "withdrawn"  # в колонке value; пустая ячейка по-прежнему ошибка


class DataError(ValueError):
    pass


def evidence(sources: Iterable[str]) -> str:
    """Класс набора цен — по худшей из них.

    synthetic — придумано; reconstructed — момент публикации посчитан по правилу;
    recorded — момент назвал источник или это время, когда значение получили мы.
    """
    grades = {
        "synthetic"
        if s.upper().startswith(SYNTHETIC_SOURCE)
        else "recorded"
        if s.endswith(":recorded")
        else "reconstructed"
        for s in sources
    }
    return min(grades, key=EVIDENCE.index) if grades else "reconstructed"


def parse_instant(text: str) -> datetime:
    """Только моменты с явным поясом; 'Z' понимаем и на Python 3.10."""
    raw = text.strip()
    if raw.endswith(("Z", "z")):
        raw = raw[:-1] + "+00:00"
    moment = datetime.fromisoformat(raw)
    if moment.utcoffset() is None:
        raise DataError(f"время без часового пояса: {text!r}")
    return moment.astimezone(timezone.utc)


def _order(obs: Version) -> tuple[datetime, datetime, int]:
    return (obs.available_at, obs.observed_at, obs.revision)


class Dataset:
    """Ряды наблюдений, каждый отсортирован по моменту доступности.

    sessions — закрытия сессий по календарю ряда. С ними исход берётся ровно на сессиях:
    если цены нужной сессии нет, точка исключается, а не подменяется соседним днём.
    """

    def __init__(
        self,
        versions: Iterable[Version],
        sessions: Mapping[str, Iterable[datetime]] | None = None,
    ) -> None:
        self.series: dict[str, list[Observation]] = {}
        self.withdrawals: dict[str, list[Withdrawal]] = {}
        seen: set[tuple[str, datetime, int]] = set()
        for obs in versions:
            key = (obs.series_id, obs.observed_at, obs.revision)
            if key in seen:
                raise DataError(f"дубль: {obs.series_id} {obs.observed_at.isoformat()}")
            seen.add(key)
            if isinstance(obs, Withdrawal):
                self.withdrawals.setdefault(obs.series_id, []).append(obs)
            else:
                self.series.setdefault(obs.series_id, []).append(obs)
        if not self.series:
            raise DataError("нет ни одного наблюдения")
        for rows in self.series.values():
            rows.sort(key=_order)
        for withdrawn in self.withdrawals.values():
            withdrawn.sort(key=_order)
        self.sessions = {sid: sorted(set(closes)) for sid, closes in (sessions or {}).items()}
        for sid, closes in self.sessions.items():
            known = set(closes)
            for item in (*self.series.get(sid, ()), *self.withdrawals.get(sid, ())):
                if item.observed_at not in known:
                    raise DataError(f"{sid}: {item.observed_at.isoformat()} не закрытие сессии")

    @property
    def synthetic(self) -> bool:
        return any(
            o.source.upper().startswith(SYNTHETIC_SOURCE)
            for rows in self.series.values()
            for o in rows
        )

    def sha256(self) -> str:
        """Хеш содержимого, а не файла: не зависит от переводов строк и порядка строк."""
        digest = hashlib.sha256()
        for series_id in sorted(self.series):
            for o in self.series[series_id]:
                row = (
                    o.series_id,
                    o.observed_at.isoformat(),
                    o.available_at.isoformat(),
                    repr(o.value),
                    "" if o.volume is None else repr(o.volume),
                    o.source,
                    str(o.revision),
                )
                digest.update(("\x1f".join(row) + "\n").encode("utf-8"))
        for series_id in sorted(self.withdrawals):
            for w in self.withdrawals[series_id]:
                times = (w.observed_at.isoformat(), w.available_at.isoformat())
                gone = (w.series_id, *times, WITHDRAWN, w.source, str(w.revision))
                digest.update(("\x1f".join(gone) + "\n").encode("utf-8"))
        for series_id in sorted(self.sessions):
            closes = (c.isoformat() for c in self.sessions[series_id])
            digest.update(("\x1f".join(("sessions", series_id, *closes)) + "\n").encode("utf-8"))
        return digest.hexdigest()

    def metadata(self) -> dict[str, Any]:
        return {
            "sha256": self.sha256(),
            "kind": "synthetic" if self.synthetic else "local",
            "series": {
                series_id: {
                    "rows": len(rows),
                    "first_observed_at": min(o.observed_at for o in rows).isoformat(),
                    "last_observed_at": max(o.observed_at for o in rows).isoformat(),
                    "sources": sorted({o.source for o in rows}),
                    "evidence": dict(
                        sorted(
                            Counter(
                                evidence((o.source,))
                                for o in (*rows, *self.withdrawals.get(series_id, ()))
                            ).items()
                        )
                    ),
                    "revised_rows": sum(1 for o in rows if o.revision > 0),
                    "withdrawals": len(self.withdrawals.get(series_id, ())),
                    "outcomes_by_calendar": series_id in self.sessions,
                }
                for series_id, rows in sorted(self.series.items())
            },
        }


def read_sessions(path: Path) -> dict[str, list[datetime]]:
    """CSV series_id,close_at: закрытия всех сессий календаря, в том числе будущих."""
    sessions: dict[str, list[datetime]] = {}
    with path.open(encoding="utf-8-sig", newline="") as handle:
        reader = csv.DictReader(handle)
        if not {"series_id", "close_at"} <= set(reader.fieldnames or ()):
            raise DataError(f"{path.name}: нужны колонки series_id и close_at")
        for line, row in enumerate(reader, start=2):
            try:
                sessions.setdefault(row["series_id"].strip(), []).append(
                    parse_instant(row["close_at"])
                )
            except (ValueError, AttributeError) as error:
                raise DataError(f"{path.name}, строка {line}: {error}") from error
    return sessions


def read_csv(paths: Sequence[Path], sessions: Path | None = None) -> Dataset:
    versions: list[Version] = []
    for path in paths:
        with path.open(encoding="utf-8-sig", newline="") as handle:
            reader = csv.DictReader(handle)
            missing = set(REQUIRED) - set(reader.fieldnames or ())
            if missing:
                raise DataError(f"{path.name}: нет колонок {sorted(missing)}")
            for line, row in enumerate(reader, start=2):
                try:
                    volume = (row.get("volume") or "").strip()
                    if row["value"].strip() == WITHDRAWN:
                        versions.append(
                            Withdrawal(
                                series_id=row["series_id"].strip(),
                                observed_at=parse_instant(row["observed_at"]),
                                available_at=parse_instant(row["available_at"]),
                                source=row["source"].strip(),
                                revision=int((row.get("revision") or "0").strip() or 0),
                            )
                        )
                        continue
                    versions.append(
                        Observation(
                            series_id=row["series_id"].strip(),
                            observed_at=parse_instant(row["observed_at"]),
                            available_at=parse_instant(row["available_at"]),
                            value=float(row["value"]),
                            volume=float(volume) if volume else None,
                            source=row["source"].strip(),
                            revision=int((row.get("revision") or "0").strip() or 0),
                        )
                    )
                except (ValueError, TypeError, AttributeError, LeakageError) as error:
                    raise DataError(f"{path.name}, строка {line}: {error}") from error
    return Dataset(versions, read_sessions(sessions) if sessions else None)


def write_csv(path: Path, observations: Iterable[Observation]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("w", encoding="utf-8", newline="") as handle:
        writer = csv.writer(handle)
        writer.writerow(COLUMNS)
        for o in observations:
            writer.writerow(
                (
                    o.series_id,
                    o.observed_at.isoformat(),
                    o.available_at.isoformat(),
                    repr(o.value),
                    "" if o.volume is None else repr(o.volume),
                    o.source,
                    o.revision,
                )
            )


class PointInTimeView:
    """Проход по ряду вперёд по времени: что было известно на as_of, с учётом ревизий."""

    def __init__(self, rows: Sequence[Observation], withdrawals: Sequence[Withdrawal] = ()) -> None:
        self._rows: Sequence[Version] = (
            sorted([*rows, *withdrawals], key=_order) if withdrawals else rows
        )
        self._next = 0
        self._times: list[datetime] = []  # только периоды, у которых сейчас есть значение
        self._latest: dict[datetime, Version] = {}
        self._vintages: list[Version] = []

    def advance(self, as_of: datetime) -> None:
        while self._next < len(self._rows) and self._rows[self._next].available_at <= as_of:
            version = self._rows[self._next]
            self._next += 1
            current = self._latest.get(version.observed_at)
            if current is not None and version.revision <= current.revision:
                self._vintages.append(version)
                continue
            if isinstance(current, Observation):
                self._vintages.append(current)
            had_value = isinstance(current, Observation)
            has_value = isinstance(version, Observation)
            if has_value and not had_value:
                bisect.insort(self._times, version.observed_at)
            elif had_value and not has_value:
                self._times.remove(version.observed_at)
            if not has_value:
                self._vintages.append(version)
            self._latest[version.observed_at] = version

    def tail(self, limit: int) -> tuple[Observation, ...]:
        latest = (self._latest[t] for t in self._times[-limit:])
        return tuple(o for o in latest if isinstance(o, Observation))

    def vintages(self) -> tuple[Version, ...]:
        """Заменённые значения и все отзывы. Вместе с tail — всё, что было известно."""
        return tuple(self._vintages)

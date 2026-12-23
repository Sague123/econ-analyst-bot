"""Локальная история: чтение CSV, проверка, метаданные, состояние «как было известно»."""

from __future__ import annotations

import bisect
import csv
import hashlib
from collections.abc import Iterable, Sequence
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from mvlab.contracts import LeakageError, Observation

COLUMNS = ("series_id", "observed_at", "available_at", "value", "volume", "source", "revision")
REQUIRED = ("series_id", "observed_at", "available_at", "value", "source")
SYNTHETIC_SOURCE = "SYNTHETIC"


class DataError(ValueError):
    pass


def parse_instant(text: str) -> datetime:
    """Только моменты с явным поясом; 'Z' понимаем и на Python 3.10."""
    raw = text.strip()
    if raw.endswith(("Z", "z")):
        raw = raw[:-1] + "+00:00"
    moment = datetime.fromisoformat(raw)
    if moment.utcoffset() is None:
        raise DataError(f"время без часового пояса: {text!r}")
    return moment.astimezone(timezone.utc)


def _order(obs: Observation) -> tuple[datetime, datetime, int]:
    return (obs.available_at, obs.observed_at, obs.revision)


class Dataset:
    """Ряды наблюдений, каждый отсортирован по моменту доступности."""

    def __init__(self, observations: Iterable[Observation]) -> None:
        self.series: dict[str, list[Observation]] = {}
        seen: set[tuple[str, datetime, int]] = set()
        for obs in observations:
            key = (obs.series_id, obs.observed_at, obs.revision)
            if key in seen:
                raise DataError(f"дубль: {obs.series_id} {obs.observed_at.isoformat()}")
            seen.add(key)
            self.series.setdefault(obs.series_id, []).append(obs)
        if not self.series:
            raise DataError("нет ни одного наблюдения")
        for rows in self.series.values():
            rows.sort(key=_order)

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
                    "revised_rows": sum(1 for o in rows if o.revision > 0),
                }
                for series_id, rows in sorted(self.series.items())
            },
        }


def read_csv(paths: Sequence[Path]) -> Dataset:
    observations: list[Observation] = []
    for path in paths:
        with path.open(encoding="utf-8-sig", newline="") as handle:
            reader = csv.DictReader(handle)
            missing = set(REQUIRED) - set(reader.fieldnames or ())
            if missing:
                raise DataError(f"{path.name}: нет колонок {sorted(missing)}")
            for line, row in enumerate(reader, start=2):
                try:
                    volume = (row.get("volume") or "").strip()
                    observations.append(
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
    return Dataset(observations)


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

    def __init__(self, rows: Sequence[Observation]) -> None:
        self._rows = rows
        self._next = 0
        self._times: list[datetime] = []
        self._latest: dict[datetime, Observation] = {}

    def advance(self, as_of: datetime) -> None:
        while self._next < len(self._rows) and self._rows[self._next].available_at <= as_of:
            obs = self._rows[self._next]
            self._next += 1
            current = self._latest.get(obs.observed_at)
            if current is None:
                bisect.insort(self._times, obs.observed_at)
            if current is None or obs.revision > current.revision:
                self._latest[obs.observed_at] = obs

    def tail(self, limit: int) -> tuple[Observation, ...]:
        return tuple(self._latest[t] for t in self._times[-limit:])

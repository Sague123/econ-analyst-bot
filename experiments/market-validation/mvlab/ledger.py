"""Журнал прогонов: сколько гипотез проверено и сколько раз открывали holdout."""

from __future__ import annotations

import hashlib
import json
from pathlib import Path
from typing import Any

DEFAULT_LEDGER = Path(__file__).resolve().parents[1] / "runs" / "ledger.jsonl"


def fingerprint(payload: Any) -> str:
    text = json.dumps(payload, sort_keys=True, ensure_ascii=False, default=str)
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def read(path: Path) -> list[dict[str, Any]]:
    if not path.exists():
        return []
    return [json.loads(line) for line in path.read_text(encoding="utf-8").splitlines() if line]


def append(path: Path, entry: dict[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("a", encoding="utf-8") as handle:
        handle.write(json.dumps(entry, ensure_ascii=False, sort_keys=True) + "\n")


def _same_holdout(old: dict[str, Any], new: dict[str, Any]) -> bool:
    if old["data_kind"] != new["data_kind"]:
        return False
    if new["data_kind"] == "synthetic":
        # другой seed синтетики — другой «мир», подглядыванием это не считается
        return bool(old["data_sha256"] == new["data_sha256"])
    shared = set(old["holdout"]) & set(new["holdout"])
    return any(
        old["holdout"][i][0] <= new["holdout"][i][1]
        and new["holdout"][i][0] <= old["holdout"][i][1]
        for i in shared
    )


def prior_openings(entries: list[dict[str, Any]], new: dict[str, Any]) -> int:
    """Число других конфигураций, уже видевших этот holdout. Точный повтор не считается."""
    return len(
        {
            e["config_hash"]
            for e in entries
            if e["stage"] == "holdout"
            and e["config_hash"] != new["config_hash"]
            and _same_holdout(e, new)
        }
    )

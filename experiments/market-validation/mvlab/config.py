"""Параметры проверки. Пороги задаются до прогона и попадают в отчёт вместе с ним."""

from __future__ import annotations

import json
from dataclasses import asdict, dataclass, fields, replace
from datetime import datetime, timezone
from pathlib import Path
from typing import Any


@dataclass(frozen=True)
class EvalConfig:
    horizon_days: int = 7
    embargo_days: int = 7  # зазор между концом обучающих исходов и началом теста
    decision_hour_utc: int = 0  # ежедневная отметка времени прогноза
    history_limit: int = 400  # сколько последних наблюдений видит предиктор
    max_staleness_days: int = 5  # старше — цена на начало или конец горизонта не годится
    min_train: int = 250
    test_fold_days: int = 30
    train_window_days: int | None = None  # None — расширяющееся окно
    holdout_start: str | None = None  # ISO-дата; задавайте явно для настоящих данных
    holdout_fraction: float = 0.2  # используется, только если holdout_start не задан
    seed: int = 7
    bootstrap_samples: int = 2000
    block_days: int = 28  # длина блока бутстрапа
    alpha: float = 0.05  # односторонний, делится на число проверок (Бонферрони)
    min_effective_n: int = 52  # неперекрывающихся исходов (год недель)
    max_abstain_rate: float = 0.5
    # выигрыш выше этого на недельной доходности — повод искать утечку
    suspicious_skill: float = 0.30
    calibration_bins: int = 10

    def __post_init__(self) -> None:
        if self.horizon_days < 1 or self.embargo_days < 0:
            raise ValueError("horizon_days >= 1 и embargo_days >= 0")
        if self.block_days < self.horizon_days:
            raise ValueError("block_days не может быть меньше горизонта: исходы перекрываются")
        if not 0 <= self.decision_hour_utc <= 23:
            raise ValueError("decision_hour_utc в диапазоне 0..23")
        if not 0.0 < self.holdout_fraction < 1.0:
            raise ValueError("holdout_fraction в (0, 1)")
        if self.min_train < 2 or self.test_fold_days < 1 or self.bootstrap_samples < 100:
            raise ValueError("min_train >= 2, test_fold_days >= 1, bootstrap_samples >= 100")

    def holdout_moment(self) -> datetime | None:
        if self.holdout_start is None:
            return None
        moment = datetime.fromisoformat(self.holdout_start)
        aware = moment if moment.tzinfo else moment.replace(tzinfo=timezone.utc)
        return aware.astimezone(timezone.utc)

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


def load_config(path: Path | None, **overrides: Any) -> EvalConfig:
    values: dict[str, Any] = {}
    if path is not None:
        values = json.loads(path.read_text(encoding="utf-8"))
        unknown = set(values) - {f.name for f in fields(EvalConfig)}
        if unknown:
            raise ValueError(f"неизвестные параметры конфигурации: {sorted(unknown)}")
    config = EvalConfig(**values)
    return replace(config, **{k: v for k, v in overrides.items() if v is not None})

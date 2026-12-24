"""Сравнение двух готовых прогонов: v1 и вариант с одним изменением.

Правило решения записано в research/experiment-*.json до расчёта, здесь оно только применяется.
Модели не запускаются: читаются report.json и журналы. Если прогоны отличаются чем-то, кроме ядра
(даты, исходы, прогнозы базовых моделей, данные), сравнения нет — ошибка.
"""

from __future__ import annotations

import argparse
import hashlib
import json
from collections import Counter
from collections.abc import Mapping, Sequence
from datetime import datetime
from pathlib import Path
from typing import Any

from mvlab import stats
from mvlab.config import EvalConfig
from mvlab.contracts import INTERVAL_LEVELS
from mvlab.engine import Row
from mvlab.external import decode_forecast
from mvlab.metrics import covered, direction_hit, effective_n, point_metrics
from mvlab.verdict import compare

CORE = "ts_analogs"
OLD, NEW = "v1", "v2"
FORMAT = "econ-experiment-comparison/1"
Raw = dict[str, Any]
Key = tuple[str, int, str]


class ExperimentError(RuntimeError):
    pass


def canonical_sha256(value: object) -> str:
    text = json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def require(condition: bool, message: str) -> None:
    if not condition:
        raise ExperimentError(message)


def load_run(directory: Path) -> tuple[Raw, dict[Key, Raw], str]:
    path = directory / "report.json"
    require(path.is_file(), f"нет {path}: сначала выполните расчёт")
    text = path.read_bytes()
    report: Raw = json.loads(text)
    rows: dict[Key, Raw] = {}
    for part in report["forecasts"].values():
        count = 0
        with (directory / part["file"]).open(encoding="utf-8") as source:
            for line in source:
                row = json.loads(line)
                rows[(row["instrument"], row["horizon_sessions"], row["as_of"])] = row
                count += 1
        require(count == part["rows"], f"{part['file']}: строк {count}, в отчёте {part['rows']}")
    require(
        len(rows) == sum(p["rows"] for p in report["forecasts"].values()),
        f"{directory}: в журнале повторяются точки",
    )
    return report, rows, hashlib.sha256(text).hexdigest()


def check_same_conditions(
    old: tuple[Raw, dict[Key, Raw]], new: tuple[Raw, dict[Key, Raw]], experiment: Raw
) -> None:
    """Единственное допустимое различие — прогнозы ядра."""
    for (report, rows), side in ((old, "baseline"), (new, "candidate")):
        require(report["format"] == "econ-validation-report/1", "неизвестный формат отчёта")
        require(
            report["protocol"]["sha256"] == experiment[side]["sha256"],
            f"{side}: отчёт посчитан не по протоколу {experiment[side]['protocol']}",
        )
        require(report["holdout"]["opened"] is False, f"{side}: holdout открыт")
        start = datetime.fromisoformat(report["holdout"]["start"] + "T00:00:00+00:00")
        for row in rows.values():
            require(
                row["stage"] == "development"
                and datetime.fromisoformat(row["as_of"]) < start
                and datetime.fromisoformat(row["label_known_at"]) <= start,
                f"{side}: точка {row['as_of']} вне периода разработки",
            )
    (a, a_rows), (b, b_rows) = old, new
    for name in ("dataClass", "blockers"):
        require(a[name] == b[name], f"прогоны различаются: {name}")
    require(a["holdout"]["start"] == b["holdout"]["start"], "граница holdout различается")
    data = [{c["name"]: c["datasetSha256"] for c in r["cells"]} for r in (a, b)]
    require(data[0] == data[1], "прогоны посчитаны на разных данных")
    require(a_rows.keys() == b_rows.keys(), "наборы дат различаются")
    for key, row in a_rows.items():
        other = b_rows[key]
        for field in row:
            if field != "forecasts":
                require(row[field] == other[field], f"{key}: различается {field}")
        bases = [{m: f for m, f in r["forecasts"].items() if m != CORE} for r in (row, other)]
        require(bases[0] == bases[1], f"{key}: прогнозы базовых моделей различаются")


def to_row(old: Raw, new: Raw) -> Row:
    forecasts = {m: decode_forecast(f) for m, f in old["forecasts"].items() if m != CORE}
    as_of = datetime.fromisoformat(old["as_of"])
    known = datetime.fromisoformat(old["label_known_at"])
    return Row(
        old["instrument"],
        as_of,
        old["target"],
        old["regime"],
        {
            **forecasts,
            OLD: decode_forecast(old["forecasts"][CORE]),
            NEW: decode_forecast(new["forecasts"][CORE]),
        },
        known,
        # Закрытий в журнале нет. Окно от прогноза до публикации исхода не короче настоящего,
        # поэтому число независимых исходов может быть занижено, но не завышено.
        base_at=as_of,
        outcome_at=known,
        evidence=old["evidence"],
    )


def answered(rows: Sequence[Row], *models: str) -> list[Row]:
    return [r for r in rows if not any(r.forecasts[m].abstained for m in models)]


def side_summary(rows: Sequence[Row], model: str, config: EvalConfig) -> Raw:
    reasons = Counter(x for r in rows if (x := r.forecasts[model].abstain_reason) is not None)
    done = answered(rows, model)
    return {
        "points": len(rows),
        "answeredShare": len(done) / len(rows),
        "refusals": dict(sorted(reasons.items())),
        **point_metrics(rows, model, config),
    }


def interval_coverage(rows: Sequence[Row], model: str) -> float | None:
    index = INTERVAL_LEVELS.index(0.8)
    hits = [v for r in rows if (v := covered(r.forecasts[model], r.target, index)) is not None]
    return sum(hits) / len(hits) if hits else None


def direction_change(rows: Sequence[Row], config: EvalConfig, key: str) -> Raw | None:
    """Доля верного знака v2 минус v1 на одних точках. Только описание."""
    pairs = [
        (r.as_of, b - a)
        for r in rows
        if (a := direction_hit(r.forecasts[OLD], r.target)) is not None
        and (b := direction_hit(r.forecasts[NEW], r.target)) is not None
    ]
    if not pairs:
        return None
    rng = stats.seeded(config.seed, key, "direction")
    e = stats.estimate_mean(
        [d for _, d in pairs],
        [t for t, _ in pairs],
        config.block_days,
        config.bootstrap_samples,
        rng,
    )
    return {"n": len(pairs), "mean": e.mean, "ci_low": e.ci_low, "ci_high": e.ci_high}


def volume_availability(old: Sequence[Raw], new: Sequence[Raw]) -> Raw:
    """Хватило ли объёма: отказы из-за него и прошлые эпизоды, выпавшие из отбора."""
    refused = 0
    lost = []
    for a, b in zip(old, new, strict=True):
        left, right = (x["forecasts"][CORE].get("meta") or {} for x in (a, b))
        refused += any("volume_ratio" in r["detail"] for r in right.get("reasons") or ())
        if left.get("eligible"):
            lost.append(1 - right["eligible"] / left["eligible"])
    return {"pointsWithoutVolume": refused, "maxEpisodesLostShare": max(lost, default=0.0)}


def judge(cell: Raw, report_cell: Raw, limit: float, config: EvalConfig) -> tuple[str, str]:
    audit = report_cell["leakage_audit"]["passed"]
    if not audit or report_cell["verdicts"][CORE]["mae"]["status"] == "suspect_leakage":
        return "check_data", "v2: возможна утечка, результату верить нельзя"

    def wins(x: Raw) -> bool:
        m = x.get("mae")
        return m is not None and m["skill"] > 0 and m["loss_reduction"]["p_value"] < limit

    if wins(cell["v1VsV2"]):
        return "worse", "v2 хуже v1 на общих датах"
    share = 1 - cell["v2"]["answeredShare"]
    if share > config.max_abstain_rate:
        return (
            "insufficient_data",
            f"отказов у v2 {share:.0%}, допустимо {config.max_abstain_rate:.0%}",
        )
    independent = cell["common"]["n_effective"]
    if independent < config.min_effective_n:
        return "insufficient_data", f"независимых исходов {independent} < {config.min_effective_n}"
    if not wins(cell["v2VsV1"]):
        return "not_confirmed", "преимущество v2 над v1 не доказано"
    if not all(wins(x) for x in cell["v2VsBaselines"].values()):
        return "not_confirmed", "v2 точнее v1, но не всех базовых моделей"
    return "better_on_validation", "v2 точнее v1 и всех базовых моделей на validation"


def compare_cell(
    old: Sequence[Raw], new: Sequence[Raw], name: str, config: EvalConfig, family: int
) -> Raw:
    rows = [to_row(a, b) for a, b in zip(old, new, strict=True)]
    baselines = sorted(m for m in rows[0].forecasts if m not in (OLD, NEW))
    both = answered(rows, OLD, NEW)
    everyone = answered(rows, OLD, NEW, *baselines)
    only = {
        OLD: [r for r in answered(rows, OLD) if r.forecasts[NEW].abstained],
        NEW: [r for r in answered(rows, NEW) if r.forecasts[OLD].abstained],
    }
    key = f"experiment|{name}"
    reference = "historical_median"
    return {
        "v1": side_summary(rows, OLD, config),
        "v2": side_summary(rows, NEW, config),
        "common": {
            "n": len(both),
            "n_effective": effective_n(both, config),
            "coverage80": {m: interval_coverage(both, m) for m in (OLD, NEW)},
        },
        "onlyOne": {
            m: {
                "n": len(xs),
                "mae": point_metrics(xs, m, config).get("mae"),
                "historicalMedianMae": point_metrics(xs, reference, config).get("mae"),
            }
            for m, xs in only.items()
        },
        "matched": {
            "n": len(everyone),
            "models": {m: point_metrics(everyone, m, config) for m in (OLD, NEW, *baselines)},
        },
        "v2VsV1": compare(rows, NEW, OLD, config, family, key),
        "v1VsV2": compare(rows, OLD, NEW, config, family, key),
        "directionChange": direction_change(both, config, key),
        "v2VsBaselines": {b: compare(rows, NEW, b, config, family, key) for b in baselines},
        "volume": volume_availability(old, new),
    }


OUTCOMES = {
    "check_data": "Сначала проверить данные: у v2 возможна утечка.",
    "worse": "Признак не берём: в части пар прогноз стал хуже.",
    "candidate_for_holdout": "Объём помог на validation. Это ещё не подтверждение: holdout закрыт.",
    "insufficient_data": "Оценить нельзя: не хватает ответов или независимых исходов.",
    "not_confirmed": "Польза объёма не подтверждена. Признак не берём.",
}


def outcome(codes: Sequence[str]) -> str:
    """По правилу регистрации: успех хотя бы одной пары и ни одной значимо худшей."""
    if not codes or all(c == "insufficient_data" for c in codes):
        return "insufficient_data"
    for bad in ("check_data", "worse"):
        if bad in codes:
            return bad
    return "candidate_for_holdout" if "better_on_validation" in codes else "not_confirmed"


def compare_runs(experiment: Raw, protocol: Raw, old_dir: Path, new_dir: Path) -> Raw:
    require(
        canonical_sha256(protocol) == experiment["candidate"]["sha256"],
        "файл протокола изменён после регистрации эксперимента",
    )
    old, old_rows, old_sha = load_run(old_dir)
    new, new_rows, new_sha = load_run(new_dir)
    check_same_conditions((old, old_rows), (new, new_rows), experiment)
    lab = protocol["lab"]
    horizons: Mapping[int, Raw] = {h["sessions"]: h for h in protocol["horizons"]}
    family = int(experiment["familySize"])
    limit = lab["alpha"] / family
    cells = []
    for report_cell in new["cells"]:
        instrument, sessions = report_cell["instrument"], report_cell["horizonSessions"]
        h = horizons[sessions]
        config = EvalConfig(
            horizon_sessions=sessions,
            embargo_days=h["embargoDays"],
            block_days=h["blockDays"],
            min_effective_n=h["minEffectiveN"],
            alpha=lab["alpha"],
            max_abstain_rate=lab["max_abstain_rate"],
            bootstrap_samples=lab["bootstrap_samples"],
            seed=lab["seed"],
        )
        keys = sorted(
            (k for k in old_rows if k[:2] == (instrument, sessions)),
            key=lambda k: datetime.fromisoformat(k[2]),
        )
        body = compare_cell(
            [old_rows[k] for k in keys],
            [new_rows[k] for k in keys],
            report_cell["name"],
            config,
            family,
        )
        code, reason = judge(body, report_cell, limit, config)
        cells.append(
            {
                "name": report_cell["name"],
                "instrument": instrument,
                "horizonSessions": sessions,
                "verdict": {"code": code, "reason": reason},
                **body,
            }
        )
    result = outcome([c["verdict"]["code"] for c in cells])
    return {
        "format": FORMAT,
        "experiment": experiment["id"],
        "experimentSha256": canonical_sha256(experiment),
        "dataClass": new["dataClass"],
        "holdout": {"start": new["holdout"]["start"], "opened": False},
        "source": {
            OLD: {"reportSha256": old_sha, "protocolSha256": old["protocol"]["sha256"]},
            NEW: {"reportSha256": new_sha, "protocolSha256": new["protocol"]["sha256"]},
        },
        "pThreshold": limit,
        "outcome": {"code": result, "text": OUTCOMES[result]},
        "blockers": new["blockers"],
        "cells": cells,
        "stop": experiment["stop"],
    }


NAMES = {"BTCUSDT.SPOT.1D": "BTC", "SPX.PROXY.1D": "SPY"}
VERDICTS = {
    "check_data": "возможна утечка",
    "worse": "хуже v1",
    "insufficient_data": "мало данных",
    "not_confirmed": "не подтверждено",
    "better_on_validation": "лучше на validation",
}


def pct(value: float | None, digits: int = 0) -> str:
    return "—" if value is None else f"{value * 100:.{digits}f}%".replace(".", ",")


def render(result: Raw) -> str:
    def pair(c: Raw) -> str:
        name = c["instrument"].removeprefix("SYN.")
        return f"{NAMES.get(name, name)}, {c['horizonSessions']}"

    def table(head: Sequence[str], rows: Sequence[Sequence[str]]) -> list[str]:
        lines = [head, ["---"] * len(head), *rows]
        return ["| " + " | ".join(r) + " |" for r in lines] + [""]

    def line(c: Raw) -> list[str]:
        m = c["matched"]["models"]
        base = [m[b]["mae"] for b in c["v2VsBaselines"] if "mae" in m[b]]
        return [
            pair(c),
            *(pct(m[s].get("mae"), 2) for s in (OLD, NEW)),
            pct(min(base) if base else None, 2),
            *(pct(m[s].get("direction")) for s in (OLD, NEW)),
            str(c["matched"]["n"]),
        ]

    synthetic = result["dataClass"] == "synthetic"
    cells = result["cells"]
    lost = max((c["volume"]["maxEpisodesLostShare"] for c in cells), default=0.0)
    without = sum(c["volume"]["pointsWithoutVolume"] for c in cells)
    return "\n".join(
        [
            "# Эксперимент v2-volume: объём как седьмой признак",
            "",
            "**Тестовый режим: цены и объёмы придуманы, о рынке отчёт ничего не говорит.**"
            if synthetic
            else "**Настоящие данные. Файл не публиковать: на цены действует лицензия источника.**",
            "",
            f"## {result['outcome']['text']}",
            "",
            *table(
                ["Пара, сессий", "Ответов v1", "Ответов v2", "Вывод", "Почему"],
                [
                    [
                        pair(c),
                        pct(c["v1"]["answeredShare"]),
                        pct(c["v2"]["answeredShare"]),
                        VERDICTS[c["verdict"]["code"]],
                        c["verdict"]["reason"],
                    ]
                    for c in cells
                ],
            ),
            "## На одинаковых датах",
            "",
            "Даты, где ответили v1, v2 и все базовые модели. Ошибка средняя, меньше — лучше.",
            "",
            *table(
                [
                    "Пара, сессий",
                    "Ошибка v1",
                    "Ошибка v2",
                    "Лучшая базовая",
                    "Верный знак v1",
                    "Верный знак v2",
                    "Дат",
                ],
                [line(c) for c in cells],
            ),
            "Числа в таблице — описание. Вывод даёт только правило, записанное до расчёта: "
            f"p < {result['pThreshold']:.5f} против v1 и против каждой базовой модели.",
            "",
            f"**Объём:** не хватило на {without} датах; из-за него выпало не больше "
            f"{pct(lost, 1)} прошлых эпизодов.",
            "",
            f"**Дальше:** {result['stop']}",
            "",
            f"Holdout с {result['holdout']['start']} закрыт. Все числа — в `comparison.json`.",
            "",
        ]
    )


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="python -m mvlab.experiment", description=__doc__)
    for name in ("experiment", "protocol", "v1", "v2", "out"):
        parser.add_argument(f"--{name}", type=Path, required=True)
    args = parser.parse_args(argv)
    try:
        result = compare_runs(
            json.loads(args.experiment.read_text(encoding="utf-8")),
            json.loads(args.protocol.read_text(encoding="utf-8")),
            args.v1,
            args.v2,
        )
    except ExperimentError as error:
        print(f"сравнение не выполнено: {error}")
        return 1
    args.out.mkdir(parents=True, exist_ok=True)
    text = json.dumps(result, ensure_ascii=False, indent=2, allow_nan=False)
    (args.out / "comparison.json").write_text(text + "\n", encoding="utf-8")
    (args.out / "comparison.md").write_text(render(result), encoding="utf-8")
    print(result["outcome"]["text"])
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

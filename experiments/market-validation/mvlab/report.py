"""Markdown из JSON-отчёта."""

from __future__ import annotations

from typing import Any

STATUS = {
    "evidence_on_holdout": "преимущество показано на holdout",
    "preliminary_dev_only": "предварительно (только разработка)",
    "not_proven": "прогнозная способность не доказана",
    "insufficient_data": "мало данных",
    "holdout_reused": "holdout использован повторно — не доказательство",
    "suspect_leakage": "подозрение на утечку",
    "invalid_leakage": "утечка: результат недействителен",
}
STAGE = {"development": "Разработка (walk-forward)", "holdout": "Финальный holdout"}


def _num(value: Any, digits: int = 4) -> str:
    return "—" if value is None else f"{value:.{digits}f}"


def _pct(value: Any) -> str:
    return "—" if value is None else f"{value:.1%}"


def _table(header: list[str], rows: list[list[str]]) -> list[str]:
    lines = [header, ["---"] * len(header), *rows]
    return ["| " + " | ".join(line) + " |" for line in lines] + [""]


def _models(stage: dict[str, Any]) -> list[str]:
    rows = []
    for name, m in stage["models"].items():
        coverage = m.get("coverage", {})
        rows.append(
            [
                name,
                str(m["n"]),
                str(m["n_effective"]),
                _pct(m["abstain_rate"]),
                _num(m.get("mae")),
                _num(m.get("brier")),
                _num(m.get("calibration", {}).get("ece"), 3),
                *[_pct(coverage.get(level, {}).get("mean")) for level in ("0.5", "0.8", "0.9")],
            ]
        )
    return _table(
        [
            "модель",
            "n",
            "n эфф.",
            "отказы",
            "MAE",
            "Brier",
            "ECE",
            "покр. 50",
            "покр. 80",
            "покр. 90",
        ],
        rows,
    )


def _comparisons(stage: dict[str, Any]) -> list[str]:
    rows = []
    for candidate, references in stage["comparisons"].items():
        for reference, cell in references.items():
            values = [candidate, reference, str(cell["n"])]
            for metric in ("mae", "brier"):
                data = cell.get(metric)
                if data is None:
                    values += ["—", "—"]
                    continue
                values += [_pct(data["skill"]), _num(data["loss_reduction"]["p_value"])]
            rows.append(values)
    return _table(["кандидат", "эталон", "n", "выигрыш MAE", "p", "выигрыш Brier", "p"], rows)


def _regimes(stage: dict[str, Any], model: str) -> list[str]:
    rows = [
        [
            name + (" (мало данных)" if c["sparse"] else ""),
            str(c["n_total"]),
            str(c["n_effective"]),
            _num(c.get("mae")),
            _num(c.get("brier")),
            _pct(c.get("coverage_0.8")),
        ]
        for name, c in stage["models"][model].get("regimes", {}).items()
    ]
    return _table(["режим", "n", "n эфф.", "MAE", "Brier", "покр. 80"], rows)


def _calibration(stage: dict[str, Any], model: str) -> list[str]:
    bins = stage["models"][model].get("calibration", {}).get("bins", [])
    rows = [
        [
            f"{b['bin'][0]:.1f}–{b['bin'][1]:.1f}",
            str(b["n"]),
            _num(b["mean_p_up"], 3),
            _num(b["share_up"], 3),
        ]
        for b in bins
    ]
    return _table(["p роста", "n", "средний прогноз", "факт. доля роста"], rows)


def render(report: dict[str, Any]) -> str:
    data, run, multiplicity = report["data"], report["run"], report["multiplicity"]
    lines = ["# Проверка недельных прогнозов", ""]
    if data["kind"] == "synthetic":
        lines += [
            "> **СИНТЕТИЧЕСКИЕ ДАННЫЕ.** Отчёт проверяет работу стенда "
            "и ничего не говорит о рынке.",
            "",
        ]
    lines += ["## Вердикты", ""]
    lines += _table(
        ["инструмент", "модель", "метрика", "вердикт", "основание"],
        [
            [instrument, candidate, metric, STATUS[v["status"]], v["reason"]]
            for instrument, result in report["instruments"].items()
            for candidate, metrics in result["verdicts"].items()
            for metric, v in metrics.items()
        ],
    )
    lines += [
        "Выигрыш = 1 − потери модели / потери эталона на общих точках. p — односторонний, "
        "блочный бутстрап; порог — alpha, делённый на число проверок "
        f"({multiplicity['comparisons_in_run']}).",
        "",
        "Конфигураций, прогнанных на этих данных: "
        f"{multiplicity['distinct_configs_on_this_data']}. "
        f"Прежних открытий holdout: {multiplicity['prior_holdout_openings']}.",
        "",
    ]
    if not report["final_holdout_opened"]:
        lines += ["Финальный holdout **не открывался** (`--final-holdout`).", ""]

    for instrument, result in report["instruments"].items():
        audit = result["leakage_audit"]
        derived = " (вычислена из доли — зафиксируйте --holdout-start)"
        lines += [
            f"## {instrument}",
            "",
            f"Точек с исходом: {result['samples']}. Исключено: {result['excluded'] or 'нет'}.",
            f"Начало holdout: {result['holdout_start']}"
            f"{derived if result['holdout_start_derived'] else ''}.",
            f"Аудит утечек: {'пройден' if audit['passed'] else 'НЕ ПРОЙДЕН'}, "
            f"проверенных моментов: {audit['probes']}.",
            "",
        ]
        for failure in audit["failures"]:
            lines.append(f"- {failure['model']}: {failure['check']} на {failure['as_of']}")
        for name, stage in result["stages"].items():
            lines += [
                f"### {STAGE[name]}",
                "",
                f"Период: {stage['period'][0][:10]} — {stage['period'][1][:10]}, "
                f"фолдов: {stage['folds']}.",
                "",
                *_models(stage),
                *_comparisons(stage),
            ]
            for candidate in stage["comparisons"]:
                lines += [f"#### {candidate}: режимы", "", *_regimes(stage, candidate)]
                lines += [f"#### {candidate}: калибровка", "", *_calibration(stage, candidate)]

    lines += [
        "## Воспроизведение",
        "",
        f"mvlab {run['mvlab_version']}, контракт {run['contract_version']}, "
        f"Python {run['python']}, seed {report['config']['seed']}.",
        f"Данные: `{data['sha256']}` ({data['kind']}). Конфигурация: `{run['config_hash']}`.",
        "",
        "Модели: " + ", ".join(f"{n} v{m['version']}" for n, m in report["models"].items()) + ".",
        "",
    ]
    return "\n".join(lines)

"""Markdown из JSON-отчёта."""

from __future__ import annotations

from typing import Any

STATUS = {
    "evidence_on_holdout": "преимущество показано на holdout",
    "preliminary_dev_only": "предварительно (только разработка)",
    "not_proven": "прогнозная способность не доказана",
    "insufficient_data": "мало данных",
    "not_applicable": "не оценивается",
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
                _pct(m.get("direction")),
                _pct(m.get("share_up")),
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
            "верный знак",
            "доля роста",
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
            _pct(c.get("direction")),
            _num(c.get("brier")),
            _pct(c.get("coverage_0.8")),
        ]
        for name, c in stage["models"][model].get("regimes", {}).items()
    ]
    return _table(["режим", "n", "n эфф.", "MAE", "верный знак", "Brier", "покр. 80"], rows)


def _matched(stage: dict[str, Any]) -> list[str]:
    lines = []
    for candidate, cell in stage["matched"].items():
        lines += [
            f"#### {candidate}: все модели на одних точках",
            "",
            f"Точек, где не отказалась ни одна модель: {cell['n']} (n эфф. {cell['n_effective']}).",
            "",
        ]
        rows = [
            [name, _num(m.get("mae")), _pct(m.get("direction")), _num(m.get("brier"))]
            for name, m in cell["models"].items()
        ]
        if rows:
            lines += _table(["модель", "MAE", "верный знак", "Brier"], rows)
    return lines


def _stability(stage: dict[str, Any], candidate: str) -> list[str]:
    cell = stage["stability"][candidate]
    rows = [
        [name if kind != "context" else f"ряд контекста: {name}", str(c["n"]), _pct(c["skill"])]
        for kind in ("regime", "context", "year")
        for name, c in cell[kind].items()
    ]
    if not rows:
        return ["Общих точек с эталоном нет.", ""]
    return [
        f"Выигрыш по MAE у {cell['reference']}: положителен в {cell['regime_positive']} из "
        f"{len(cell['regime'])} режимов и в {cell['year_positive']} из {len(cell['year'])} лет.",
        "",
        *_table(["режим или год", "n", "выигрыш MAE"], rows),
    ]


def _simulation(cell: dict[str, Any] | None) -> list[str]:
    if cell is None:
        return []
    return [
        "#### Учебная симуляция издержек",
        "",
        f"Не стратегия и не обещание доходности. {cell['period'][0][:10]} — "
        f"{cell['period'][1][:10]}, сделки на следующем закрытии, "
        f"{cell['cost_bps_per_side']:g} б.п. за сторону, удержание {cell['hold_sessions']} сессий, "
        "только покупка.",
        "",
        *_table(
            ["правило", "итог", "макс. просадка", "средняя позиция", "сделок", "издержки"],
            [
                [
                    name,
                    _pct(s["total_return"]),
                    _pct(s["max_drawdown"]),
                    _pct(s["average_position"]),
                    str(s["trades"]),
                    _pct(s["costs_paid"]),
                ]
                for name, s in cell["strategies"].items()
            ],
        ),
    ]


def _calibration(stage: dict[str, Any], model: str) -> list[str]:
    bins = stage["models"][model].get("calibration", {}).get("bins", [])
    if not bins:
        raw = stage["models"][model].get("raw_frequency")
        note = (
            f" Сырая частота роста (не вероятность): в среднем {_pct(raw['mean_share'])}, "
            f"наименьшая выборка {raw['min_sample']}."
            if raw
            else ""
        )
        return [f"Вероятности модель не даёт, калибровать нечего.{note}", ""]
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


def _horizon(config: dict[str, Any]) -> str:
    sessions = config.get("horizon_sessions")
    return f"{config['horizon_days']} дней" if sessions is None else f"{sessions} сессий"


EVIDENCE = {
    "synthetic": "синтетика",
    "reconstructed": "восстановлено расчётом",
    "recorded": "записано в момент публикации или получения",
}


def _evidence(counts: dict[str, int]) -> str:
    return ", ".join(f"{EVIDENCE[k]}: {n}" for k, n in counts.items()) or "нет"


def render(report: dict[str, Any]) -> str:
    data, run, multiplicity = report["data"], report["run"], report["multiplicity"]
    lines = [f"# Проверка прогнозов: горизонт {_horizon(report['config'])}", ""]
    if data["kind"] == "synthetic":
        lines += [
            "> **СИНТЕТИЧЕСКИЕ ДАННЫЕ.** Отчёт проверяет работу стенда "
            "и ничего не говорит о рынке.",
            "",
        ]
    elif not any("recorded" in s["evidence"] for s in data["series"].values()):
        lines += [
            "> **ВОССТАНОВЛЕННАЯ ИСТОРИЯ.** Моменты публикации посчитаны по правилу, а прежние "
            "версии значений неизвестны. Это не проверка на записанных данных.",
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
                f"Точек по происхождению цен — {_evidence(stage['evidence'])}.",
                "",
                *_models(stage),
                *_comparisons(stage),
                *_matched(stage),
                *_simulation(stage["simulation"]),
            ]
            for candidate in stage["comparisons"]:
                lines += [f"#### {candidate}: режимы", "", *_regimes(stage, candidate)]
                lines += [f"#### {candidate}: устойчивость", "", *_stability(stage, candidate)]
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

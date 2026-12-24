"""python -m mvlab synth|run"""

from __future__ import annotations

import argparse
import importlib
import json
import os
import shlex
import sys
from pathlib import Path
from typing import Any

from mvlab import ledger, synthetic
from mvlab.config import load_config
from mvlab.contracts import LeakageError, PredictorFactory
from mvlab.data import read_csv, write_csv
from mvlab.engine import close
from mvlab.evaluate import evaluate
from mvlab.external import ExternalError, external_factory
from mvlab.report import render


def _parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(prog="mvlab", description="Проверка недельных прогнозов")
    commands = parser.add_subparsers(dest="command", required=True)

    synth = commands.add_parser("synth", help="СИНТЕТИЧЕСКИЕ данные для проверки стенда")
    synth.add_argument("--kind", choices=synthetic.KINDS, default="random_walk")
    synth.add_argument("--days", type=int, default=2000)
    synth.add_argument("--seed", type=int, default=1)
    synth.add_argument("--weekdays-only", action="store_true")
    synth.add_argument("--out", type=Path, required=True)

    run = commands.add_parser("run", help="прогнать проверку на локальной истории")
    run.add_argument("--data", type=Path, nargs="+", required=True)
    run.add_argument("--sessions", type=Path, help="CSV закрытий сессий: series_id,close_at")
    run.add_argument("--instruments", required=True, help="через запятую")
    run.add_argument("--out", type=Path, required=True, help="каталог отчёта")
    run.add_argument("--config", type=Path)
    run.add_argument("--holdout-start")
    run.add_argument("--seed", type=int)
    run.add_argument("--final-holdout", action="store_true")
    run.add_argument("--predictor", action="append", default=[], help="модуль:фабрика")
    run.add_argument("--predictor-cmd", action="append", default=[], help="внешний процесс")
    run.add_argument("--ledger", type=Path, default=ledger.DEFAULT_LEDGER)
    return parser


def _load_predictors(
    specs: list[str], commands: list[str], history_limit: int, seed: int
) -> dict[str, PredictorFactory]:
    factories: list[PredictorFactory] = []
    if specs:
        sys.path.insert(0, os.getcwd())
    for spec in specs:
        module, _, attribute = spec.partition(":")
        try:
            factories.append(getattr(importlib.import_module(module), attribute))
        except (ImportError, AttributeError) as error:
            raise ValueError(f"--predictor {spec}: {error}") from error
    for command in commands:
        # в Windows обратные слэши в путях не должны считаться экранированием
        parts = [p.strip('"') for p in shlex.split(command, posix=os.name != "nt")]
        factories.append(external_factory(parts, history_limit))
    named: dict[str, PredictorFactory] = {}
    for factory in factories:
        model = factory(seed)
        close(model)
        if model.name in named:
            raise ValueError(f"два предиктора с именем {model.name}")
        named[model.name] = factory
    return named


def _run(args: argparse.Namespace) -> int:
    config = load_config(args.config, holdout_start=args.holdout_start, seed=args.seed)
    extra = _load_predictors(args.predictor, args.predictor_cmd, config.history_limit, config.seed)
    instruments = [i.strip() for i in args.instruments.split(",") if i.strip()]
    forecasts: list[dict[str, Any]] = []
    report = evaluate(
        read_csv(args.data, args.sessions),
        instruments,
        config,
        extra,
        args.final_holdout,
        args.ledger,
        forecasts,
    )
    args.out.mkdir(parents=True, exist_ok=True)
    (args.out / "report.json").write_text(
        json.dumps(report, ensure_ascii=False, indent=2, allow_nan=False), encoding="utf-8"
    )
    (args.out / "report.md").write_text(render(report), encoding="utf-8")
    with (args.out / "forecasts.jsonl").open("w", encoding="utf-8", newline="\n") as handle:
        for row in forecasts:
            handle.write(json.dumps(row, ensure_ascii=False, allow_nan=False) + "\n")
    leaked = False
    for instrument, result in report["instruments"].items():
        leaked |= not result["leakage_audit"]["passed"]
        for candidate, metrics in result["verdicts"].items():
            for metric, verdict in metrics.items():
                print(f"{instrument} {candidate} {metric}: {verdict['status']}")
    print(f"отчёт: {args.out / 'report.md'}")
    return 3 if leaked else 0


def main(argv: list[str] | None = None) -> int:
    for stream in (sys.stdout, sys.stderr):
        reconfigure = getattr(stream, "reconfigure", None)
        if reconfigure is not None:  # консоль Windows не обязана быть в UTF-8
            reconfigure(encoding="utf-8", errors="replace")
    args = _parser().parse_args(argv)
    try:
        if args.command == "synth":
            rows = synthetic.generate(
                args.kind, args.days, args.seed, weekdays_only=args.weekdays_only
            )
            write_csv(args.out, rows)
            print(f"СИНТЕТИКА ({args.kind}, seed {args.seed}): {len(rows)} строк в {args.out}")
            return 0
        return _run(args)
    except (ValueError, LeakageError, ExternalError, OSError) as error:
        print(f"ошибка: {error}", file=sys.stderr)
        return 2

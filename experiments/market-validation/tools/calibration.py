"""Как часто стенд ошибается: много СИНТЕТИЧЕСКИХ миров с шумом и с заложенным сигналом.

python -m tools.calibration            # 200+200+40 прогонов, несколько минут на 4 ядрах
"""

from __future__ import annotations

import argparse
import sys
import tempfile
from collections import Counter
from concurrent.futures import ProcessPoolExecutor
from pathlib import Path

from mvlab import synthetic
from mvlab.config import EvalConfig
from mvlab.data import Dataset
from mvlab.evaluate import evaluate


def one(job: tuple[str, int, int]) -> dict[str, str]:
    kind, days, seed = job
    data = Dataset(synthetic.generate(kind, days, seed))
    with tempfile.TemporaryDirectory() as temp:
        report = evaluate(
            data, ["SYN-A"], EvalConfig(), final_holdout=True, ledger_path=Path(temp) / "l.jsonl"
        )
    result = report["instruments"]["SYN-A"]
    out = {m: v["status"] for m, v in result["verdicts"]["price_ridge"].items()}
    out["audit"] = "passed" if result["leakage_audit"]["passed"] else "failed"
    dev = result["stages"]["development"]["comparisons"]["price_ridge"].values()
    limit = EvalConfig().alpha / report["multiplicity"]["comparisons_in_run"]
    for m in ("mae", "brier"):
        beats = all(c[m]["skill"] > 0 and c[m]["loss_reduction"]["p_value"] < limit for c in dev)
        out[f"dev_{m}"] = "beats all" if beats else "no"
    return out


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--noise-seeds", type=int, default=200)
    parser.add_argument("--signal-seeds", type=int, default=40)
    args = parser.parse_args()
    plan = (
        ("random_walk", 2000, args.noise_seeds),
        ("vol_regimes", 2000, args.noise_seeds),
        ("momentum", 3500, args.signal_seeds),
    )
    with ProcessPoolExecutor() as pool:
        for kind, days, seeds in plan:
            results = list(pool.map(one, [(kind, days, s) for s in range(seeds)]))
            sys.stdout.write(f"{kind}: дней {days}, seed 0..{seeds - 1}\n")
            for key in ("dev_mae", "dev_brier", "mae", "brier", "audit"):
                sys.stdout.write(f"  {key}: {dict(Counter(r[key] for r in results))}\n")


if __name__ == "__main__":
    main()

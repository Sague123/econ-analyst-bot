import json
import shutil
import sys
import unittest
from contextlib import redirect_stderr, redirect_stdout
from io import StringIO
from pathlib import Path
from tempfile import TemporaryDirectory

from mvlab.cli import main
from mvlab.external import ExternalError, SubprocessPredictor, external_factory
from tests.helpers import dataset, run

ROOT = Path(__file__).resolve().parents[1]
NODE_EXAMPLE = [shutil.which("node") or "node", str(ROOT / "examples" / "predictor-median.mjs")]


def call(*args: str) -> tuple[int, str]:
    out = StringIO()
    with redirect_stdout(out), redirect_stderr(out):
        code = main(list(args))
    return code, out.getvalue()


class ExternalTest(unittest.TestCase):
    @unittest.skipUnless(shutil.which("node"), "нужен node")
    def test_node_predictor_matches_builtin_baseline(self) -> None:
        report = run(dataset(days=700), extra={"node_median": external_factory(NODE_EXAMPLE, 400)})
        result = report["instruments"]["SYN-A"]
        self.assertTrue(result["leakage_audit"]["passed"])
        for name in ("development", "holdout"):
            models = result["stages"][name]["models"]
            for metric in ("mae", "brier"):
                self.assertEqual(models["node_median"][metric], models["historical_median"][metric])

    def test_broken_predictor_is_an_error(self) -> None:
        with self.assertRaises(ExternalError):
            SubprocessPredictor([sys.executable, "-c", "pass"], 1, 10)
        with self.assertRaises(ExternalError):
            SubprocessPredictor([sys.executable, "-c", "import time; time.sleep(30)"], 1, 10, 0.5)


class CliTest(unittest.TestCase):
    def test_end_to_end_and_reproducibility(self) -> None:
        with TemporaryDirectory() as temp:
            root = Path(temp)
            data = str(root / "syn.csv")
            self.assertEqual(call("synth", "--days", "900", "--out", data)[0], 0)
            reports = []
            for name in ("first", "second"):
                code, text = call(
                    "run",
                    "--data",
                    data,
                    "--instruments",
                    "SYN-A",
                    "--out",
                    str(root / name),
                    "--ledger",
                    str(root / "ledger.jsonl"),
                    "--final-holdout",
                    "--predictor",
                    "tests.helpers:median_factory",
                )
                self.assertEqual(code, 0, text)
                reports.append(json.loads((root / name / "report.json").read_text("utf-8")))
            markdown = (root / "first" / "report.md").read_text("utf-8")
            self.assertIn("СИНТЕТИЧЕСКИЕ ДАННЫЕ", markdown)
            self.assertIn("spy", reports[0]["instruments"]["SYN-A"]["verdicts"])
            for report in reports:
                del report["run"]["generated_at"]
            self.assertEqual(reports[0], reports[1])

    def test_errors_are_exit_code_2(self) -> None:
        with TemporaryDirectory() as temp:
            data = str(Path(temp) / "syn.csv")
            call("synth", "--days", "300", "--out", data)
            code, text = call(
                "run",
                "--data",
                data,
                "--instruments",
                "BTC",
                "--out",
                temp,
                "--ledger",
                str(Path(temp) / "l"),
            )
            self.assertEqual(code, 2)
            self.assertIn("нет ряда BTC", text)
            code, text = call(
                "run",
                "--data",
                data,
                "--instruments",
                "SYN-A",
                "--out",
                temp,
                "--predictor",
                "tests.helpers:no_such",
            )
            self.assertEqual(code, 2)
            self.assertIn("no_such", text)


if __name__ == "__main__":
    unittest.main()

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import { LAB_DIR } from "../src/research/pipeline/lab.js";

/**
 * Эксперимент v2-volume одной командой: расчёт v2 в отдельной папке и сравнение с готовым v1.
 *   npm run research:experiment                  — настоящие файлы, база DATABASE_URL
 *   npm run research:experiment -- --synthetic   — придуманные, база TEST_DATABASE_URL
 * Описание — docs/EXPERIMENT-V2-VOLUME.md. Папка v1 только читается, holdout не открывается.
 */
const EXPERIMENT = "research/experiment-v2-volume.json";
const REPORTS = "experiments/market-validation/reports";

async function fingerprint(dir: string): Promise<string> {
  const hash = createHash("sha256");
  for (const name of (await readdir(dir)).filter((f) => /^(report|manifest)\.json$|^forecasts\..*\.jsonl$/.test(f)).sort()) {
    hash.update(name).update(await readFile(path.join(dir, name)));
  }
  return hash.digest("hex");
}

function run(command: string, args: readonly string[], cwd: string, allowed: readonly number[]): void {
  const { status, error } = spawnSync(command, args, { cwd, stdio: "inherit", env: { ...process.env, PYTHONUTF8: "1" } });
  if (error) throw error;
  if (status === null || !allowed.includes(status)) throw new Error(`${path.basename(command)} ${args.join(" ")}: код ${status}`);
}

async function main(): Promise<void> {
  const { values } = parseArgs({ options: { synthetic: { type: "boolean", default: false }, v1: { type: "string" }, jobs: { type: "string" }, "compare-only": { type: "boolean", default: false } } });
  const kind = values.synthetic ? "synthetic" : "real";
  const v1 = path.resolve(values.v1 ?? `${REPORTS}/validation/${kind}`);
  const root = path.resolve(`${REPORTS}/experiments/v2-volume/${kind}`);
  const v2 = path.join(root, "v2");
  const experiment = JSON.parse(await readFile(EXPERIMENT, "utf8"));
  const report = await readFile(path.join(v1, "report.json"), "utf8").then(JSON.parse, () => {
    throw new Error(`нет отчёта v1 в ${v1}: сначала npm run research:validate${values.synthetic ? " -- --synthetic" : ""}`);
  });
  if (report.protocol.sha256 !== experiment.baseline.sha256) throw new Error("отчёт v1 посчитан по другому протоколу");
  if (report.dataClass !== kind) throw new Error(`отчёт v1 — ${report.dataClass}, а запуск — ${kind}`);
  const before = await fingerprint(v1);
  if (!values["compare-only"]) {
    // Код 2 — нет части рядов. Если их не было и у v1, сравнение проверит это и пройдёт.
    const args = ["--protocol", experiment.candidate.protocol, "--out", path.relative(process.cwd(), v2)];
    if (values.synthetic) args.push("--synthetic");
    else args.push("--received-by", report.receivedBy);
    if (values.jobs) args.push("--jobs", values.jobs);
    run(process.execPath, ["--import", "tsx", "scripts/research-validate.ts", ...args], process.cwd(), [0, 2]);
  }
  const python = process.env.PYTHON || (process.platform === "win32" ? "py" : "python3");
  const files = { experiment: EXPERIMENT, protocol: experiment.candidate.protocol, v1, v2, out: root };
  run(python, ["-m", "mvlab.experiment", ...Object.entries(files).flatMap(([k, f]) => [`--${k}`, path.resolve(f)])], LAB_DIR, [0]);
  if ((await fingerprint(v1)) !== before) throw new Error("папка v1 изменилась во время расчёта");
  process.stdout.write(`отчёт v1 не изменён\n${path.join(root, "comparison.md")}\n`);
}

main().catch((err: unknown) => {
  process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
  process.exitCode = 1;
});

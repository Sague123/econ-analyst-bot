// Сверка: метрики дашборда по forecasts.jsonl против report.json стенда (только разработка).
// node dashboard/parity.mjs <каталог прогона>
import { readFile } from "node:fs/promises";
import path from "node:path";
import { loadRuns } from "./adapter/load.js";
import { modelMetrics } from "./web/lib/metrics.js";

const dir = path.resolve(process.argv[2] ?? "experiments/market-validation/reports/research-demo");
const data = await loadRuns([dir]);
if (data.errors.length || !data.experiments.length) {
  process.stderr.write(`${data.errors.join("\n") || "прогон не загружен"}\n`);
  process.exit(2);
}
const read = (file) => readFile(path.join(dir, file), "utf8").then(JSON.parse);
const report = await read("lab/report.json").catch(() => read("report.json"));
const experiment = data.experiments[0];

let checked = 0;
const failures = [];
const same = (what, a, b) => {
  checked++;
  if (!(Math.abs(a - b) < 1e-12)) failures.push(`${what}: дашборд ${a}, стенд ${b}`);
};
for (const [instrument, result] of Object.entries(report.instruments)) {
  const rows = experiment.rows.filter((r) => r.instrument === instrument);
  for (const model of experiment.models) {
    const ours = modelMetrics(rows, model);
    const lab = result.stages.development.models[model.id];
    const at = `${instrument} ${model.id}`;
    same(`${at} n_total`, ours.nTotal, lab.n_total);
    same(`${at} n`, ours.n, lab.n);
    same(`${at} отказы`, ours.refusalRate, lab.abstain_rate);
    if (lab.mae !== undefined) same(`${at} MAE`, ours.mae, lab.mae);
    for (const [level, cell] of Object.entries(lab.coverage ?? {})) same(`${at} покрытие ${level}`, ours.coverage[level], cell.mean);
  }
}
process.stdout.write(`сверено значений: ${checked}, расхождений: ${failures.length}, строк holdout отсечено: ${experiment.holdout.droppedRows}\n`);
for (const f of failures) process.stdout.write(`${f}\n`);
process.exit(failures.length || !checked ? 1 : 0);

import { writeFile } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import { diagnoseDir, renderDiagnostics } from "../src/research/diagnostics/index.js";

/**
 * Диагностика готового прогона: npm run research:diagnose [-- --synthetic | --dir папка]
 * Пишет diagnostics.json и diagnostics.md рядом с отчётом. Ни базы, ни сети, ни пересчёта моделей.
 */
const { values } = parseArgs({ options: { synthetic: { type: "boolean", default: false }, dir: { type: "string" } } });
const dir = path.resolve(values.dir ?? `experiments/market-validation/reports/validation/${values.synthetic ? "synthetic" : "real"}`);
try {
  const d = await diagnoseDir(dir, "research/protocol-v1.json");
  await writeFile(path.join(dir, "diagnostics.json"), `${JSON.stringify(d, null, 2)}\n`);
  await writeFile(path.join(dir, "diagnostics.md"), renderDiagnostics(d));
  process.stdout.write(`${d.dataClass === "synthetic" ? "СИНТЕТИКА: о рынке ничего не говорит\n" : ""}${d.summary.headline}\n${d.summary.facts.map((f) => `  ${f}\n`).join("")}${path.join(dir, "diagnostics.md")}\n`);
} catch (err) {
  process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
  process.exitCode = 1;
}

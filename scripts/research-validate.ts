import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { availableParallelism } from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { loadConfig } from "../src/common/config.js";
import { createPool, type Pool } from "../src/common/db.js";
import { createLogger } from "../src/common/logger.js";
import { FileArchive, FileImporter } from "../src/marketdata/index.js";
import { DATASETS, manifestOf, readProtocol, registerCatalog, renderValidation, runProtocol, syntheticTwin } from "../src/research/validation/index.js";
import { buildDist } from "../test/helpers/lab.js";
import { createTestDb } from "../test/helpers/marketdata.js";
import { syntheticSourceFiles } from "../test/helpers/source-files.js";

/**
 * Единый запуск проверки по протоколу. Holdout не открывается ни при каких параметрах.
 *   npm run research:validate                    — по импортированным файлам, база DATABASE_URL
 *   npm run research:validate -- --synthetic     — тот же путь на придуманных файлах, база TEST_DATABASE_URL
 * Описание — docs/VALIDATION.md. Код выхода 2 — данных нет или есть не все.
 */
async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      synthetic: { type: "boolean", default: false },
      protocol: { type: "string", default: "research/protocol-v1.json" },
      out: { type: "string" },
      jobs: { type: "string", default: String(Math.max(1, Math.min(3, Math.floor(availableParallelism() / 2)))) },
      "received-by": { type: "string" },
    },
  });
  const name = values.synthetic ? "synthetic" : "real";
  const protocol = await readProtocol(values.protocol);
  const outDir = path.resolve(values.out ?? `experiments/market-validation/reports/${protocol.id === "v1" ? "validation" : `experiments/${protocol.id}`}/${name}`);
  if (path.relative(process.cwd(), outDir).startsWith("..")) throw new Error("--out — каталог внутри репозитория: пути входят в конфигурацию стенда");
  const step = (text: string) => process.stdout.write(`${new Date().toISOString().slice(11, 19)} ${text}\n`);
  const jobs = Number(values.jobs);
  if (!Number.isInteger(jobs) || jobs < 1) throw new Error("--jobs — целое число от 1");
  // Прогон начинается с очистки папки: чужой отчёт так терять нельзя.
  const previous = await readFile(path.join(outDir, "report.json"), "utf8").then((t) => JSON.parse(t).protocol?.id as string, () => null);
  if (previous !== null && previous !== protocol.id) throw new Error(`в ${outDir} лежит отчёт по протоколу ${previous}: укажите другую папку --out`);

  step("сборка моста");
  buildDist();
  let pool: Pool;
  let close: () => Promise<void>;
  if (values.synthetic) {
    step("синтетика: своя база, файлы в формате источников, импорт");
    const db = await createTestDb();
    ({ pool } = db);
    close = db.drop;
    await importSynthetic(pool).catch(async (err: unknown) => {
      await close();
      throw err;
    });
  } else {
    pool = createPool(loadConfig(["db"]).db, "analyst:validate");
    close = () => pool.end();
  }
  try {
    const receivedBy = values["received-by"] ? new Date(values["received-by"]) : new Date();
    if (Number.isNaN(receivedBy.getTime())) throw new Error("--received-by — момент вида 2026-12-24T12:00:00Z");
    const result = await runProtocol({ pool, protocol, protocolFile: values.protocol, outDir, receivedBy, synthetic: values.synthetic, step, jobs });
    const git = (...args: string[]) => execFileSync("git", args, { encoding: "utf8" }).trim();
    result.run = {
      generatedAt: new Date().toISOString(),
      command: [
        "npm run research:validate --",
        values.synthetic ? "--synthetic" : `--received-by ${receivedBy.toISOString()}`,
        ...(protocol.id === "v1" ? [] : [`--protocol ${values.protocol}`]),
        ...(values.out ? [`--out ${values.out}`] : []),
      ].join(" "),
      commit: git("rev-parse", "HEAD"),
      uncommittedChanges: git("status", "--porcelain", "--untracked-files=no") !== "",
      node: process.version,
      python: result.cells[0]?.python ?? null,
      platform: process.platform,
    };
    await writeFile(path.join(outDir, "report.json"), `${JSON.stringify(result, null, 2)}\n`);
    await writeFile(path.join(outDir, "manifest.json"), `${JSON.stringify(manifestOf(result), null, 2)}\n`);
    await writeFile(path.join(outDir, "report.md"), renderValidation(result));
    step(`отчёт: ${path.relative(process.cwd(), path.join(outDir, "report.md"))}`);
    if (result.blockers.length > 0) {
      for (const b of result.blockers) process.stderr.write(`нет данных: ${b.series} — ${b.reason}\n`);
      process.exitCode = 2;
    }
  } finally {
    await close();
  }
}

async function importSynthetic(pool: Pool): Promise<void> {
  const twins = new Map(DATASETS.map((d) => [d.key, syntheticTwin(d)]));
  await registerCatalog(pool, [...twins.values()]);
  const dir = await mkdtemp("experiments/market-validation/data-synthetic-");
  try {
    const importer = new FileImporter({ pool, log: createLogger("import", "silent"), archive: new FileArchive(dir), termsVersion: "synthetic" });
    for (const [key, files] of Object.entries(syntheticSourceFiles("2024-12-31"))) {
      const d = twins.get(key)!;
      for (const f of files) await importer.import(d.series.id, d.parse, f, d.requireChecksum);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

main().catch((err: unknown) => {
  process.stderr.write(`${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`);
  process.exitCode = 1;
});

import { execFileSync } from "node:child_process";
import { readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import { DEFAULT_CONFIG, findAnalogs, type AnalyticsConfigOverrides, type Measure } from "../src/research/analytics/index.js";
import { canonicalJson, loadDataset, PREDICTOR_NAME, provenanceOf, REQUIRED_QUANTILES, runLab, sha256, toAnalyticsInput, writeDataset, type ResearchDataset } from "../src/research/pipeline/index.js";
import { buildDist } from "../test/helpers/lab.js";
import { at, createTestDb } from "../test/helpers/marketdata.js";
import { COIN, createWorld, datasetRequest, EVENT, INDEX, STOCK, YIELD } from "../test/helpers/research-world.js";

/**
 * Сквозной запуск на СИНТЕТИКЕ: чистая база → миграции → загрузка → снимок → ядро → стенд → отчёт.
 * npm run research:demo [-- --out <каталог внутри репозитория>]. Нужна TEST_DATABASE_URL с правом CREATEDB:
 * запуск создаёт свою базу и удаляет её. Описание — docs/RESEARCH-PIPELINE.md.
 */

const FROM = "2023-07-01";
const LAST_SESSION = "2026-11-30";
const AS_OF = at("2026-12-01T01:00:00Z");
/** Граница holdout задана до запуска. Данные синтетические, поэтому открыть его здесь можно. */
const HOLDOUT_START = "2025-11-15";
const INSTRUMENTS = [COIN, INDEX];
const CONFIG: AnalyticsConfigOverrides = {
  benchmarks: [STOCK, YIELD],
  // Пороги ядра — по умолчанию; квантили дополнены теми, что нужны интервалам стенда.
  analogs: { quantiles: [...REQUIRED_QUANTILES] },
};

/* eslint-disable @typescript-eslint/no-explicit-any -- отчёт стенда приходит из Python без типов */
async function main(): Promise<void> {
  const { values } = parseArgs({ options: { out: { type: "string", default: "experiments/market-validation/reports/research-demo" } } });
  const out = path.resolve(values.out);
  if (path.relative(process.cwd(), out).startsWith("..")) throw new Error("--out — каталог внутри репозитория: пути входят в конфигурацию стенда");
  const step = (text: string) => process.stdout.write(`${new Date().toISOString().slice(11, 19)} ${text}\n`);

  step("сборка моста");
  buildDist();
  step("база, миграции, загрузка синтетики");
  const db = await createTestDb();
  let dataset: ResearchDataset;
  const gate: { cutoff: string; value: number | null; ref: string; replayIdentical: boolean }[] = [];
  try {
    const world = await createWorld(db.pool, { from: FROM, to: LAST_SESSION });
    const load = (asOf: Date) => loadDataset(db.pool, datasetRequest(FROM, asOf), world.clock);
    const live: ResearchDataset[] = [];
    for (const cutoff of EVENT.cutoffs) {
      await world.advance(cutoff);
      live.push(await load(cutoff));
    }
    await world.advance(AS_OF);
    dataset = await load(AS_OF);
    for (const [i, cutoff] of EVENT.cutoffs.entries()) {
      const effective = dataset.series.find((s) => s.id === INDEX)!.versions.filter((v) => v.date === EVENT.date && v.availableAt <= cutoff).at(-1)!;
      gate.push({
        cutoff: cutoff.toISOString(),
        value: effective.value,
        ref: effective.ref,
        replayIdentical: canonicalJson(await load(cutoff)) === canonicalJson(live[i]),
      });
    }
  } finally {
    await db.drop();
  }
  if (gate.some((g) => !g.replayIdentical)) throw new Error(`повтор старого снимка разошёлся: ${JSON.stringify(gate)}`);

  step("аналитика на момент снимка");
  const analytics = INSTRUMENTS.map((id) => {
    const r = findAnalogs(toAnalyticsInput(dataset, id), CONFIG);
    const versions = dataset.series.find((s) => s.id === id)!.versions;
    return {
      instrument: id,
      anchorDate: r.current.anchorDate,
      anchorRef: versions.filter((v) => v.date === r.current.anchorDate).at(-1)?.ref ?? null,
      regime: r.current.regime,
      features: r.current.features,
      analogs: { status: r.status, coverage: r.coverage, ...(r.status === "ok" ? { outcomes: r.outcomes, baseline: r.baseline } : { reasons: r.reasons }) },
    };
  });

  step("стенд: walk-forward, holdout на синтетике, аудит утечек (около трёх минут)");
  await rm(out, { recursive: true, force: true });
  const labDir = path.join(out, "lab");
  const manifest = await writeDataset(path.join(out, "data"), dataset, CONFIG);
  process.stdout.write(
    await runLab({
      dataDir: path.join(out, "data"),
      outDir: labDir,
      ledger: path.join(out, "ledger.jsonl"),
      configFile: "experiments/market-validation/configs/research-demo.json",
      instruments: INSTRUMENTS,
      holdoutStart: HOLDOUT_START,
      openHoldout: true,
    }),
  );
  const lab = JSON.parse(await readFile(path.join(labDir, "report.json"), "utf8"));
  if (!lab.models[PREDICTOR_NAME]) throw new Error("в отчёте стенда нет моста");

  const git = (...args: string[]) => execFileSync("git", args, { encoding: "utf8" }).trim();
  const result = {
    kind: "synthetic",
    /** Единственный раздел, который меняется от запуска к запуску. */
    run: {
      generatedAt: new Date().toISOString(),
      commit: git("rev-parse", "HEAD"),
      uncommittedChanges: git("status", "--porcelain", "--untracked-files=no") !== "",
      node: process.version,
      python: lab.run.python,
      platform: process.platform,
    },
    dataset: {
      from: manifest.from,
      asOf: manifest.asOf,
      receivedBy: manifest.receivedBy,
      sha256: manifest.datasetSha256,
      calendarsSha256: manifest.calendarsSha256,
      analyticsConfigSha256: manifest.configSha256,
      series: dataset.series.map((s) => ({ id: s.id, frequency: s.frequency, calendar: s.calendarId, role: s.role, status: s.status, ...provenanceOf(s), missing: s.missing, pending: s.pending })),
    },
    gate: { series: INDEX, date: EVENT.date, cutoffs: gate },
    analyticsConfig: { overrides: CONFIG, defaultsSha256: sha256(canonicalJson(DEFAULT_CONFIG)) },
    analytics,
    lab: {
      configHash: lab.run.config_hash,
      dataSha256: lab.data.sha256,
      config: lab.config,
      models: Object.fromEntries(Object.entries<any>(lab.models).map(([n, m]) => [n, m.version])),
      multiplicity: lab.multiplicity,
      instruments: Object.fromEntries(
        Object.entries<any>(lab.instruments).map(([id, r]) => [
          id,
          {
            samples: r.samples,
            excluded: r.excluded,
            leakageAudit: r.leakage_audit,
            verdicts: r.verdicts,
            stages: Object.fromEntries(Object.entries<any>(r.stages).map(([stage, s]) => [stage, { period: s.period, folds: s.folds, models: Object.fromEntries(Object.entries<any>(s.models).map(([n, m]) => [n, summary(m)])) }])),
          },
        ]),
      ),
    },
  };
  await writeFile(path.join(out, "report.json"), `${JSON.stringify(result, null, 2)}\n`);
  await writeFile(path.join(out, "report.md"), render(result));
  step(`отчёт: ${path.relative(process.cwd(), path.join(out, "report.md"))}`);
}

const summary = (m: any) => ({
  n: m.n,
  nTotal: m.n_total,
  nEffective: m.n_effective,
  abstainRate: m.abstain_rate,
  abstainReasons: m.abstain_reasons,
  mae: m.mae ?? null,
  brier: m.brier ?? null,
  ece: m.calibration?.ece ?? null,
  coverage: m.coverage ? Object.fromEntries(Object.entries<any>(m.coverage).map(([level, c]) => [level, c.mean])) : null,
});

const num = (v: number | null | undefined, digits = 4) => (v === null || v === undefined ? "—" : v.toFixed(digits));
const pct = (v: number | null | undefined) => (v === null || v === undefined ? "—" : `${(v * 100).toFixed(1)}%`);
const measure = (m: Measure) => (m.value === null ? `нет: ${m.reason}` : num(m.value));
const table = (head: string[], rows: (string | number)[][]) => [head, head.map(() => "---"), ...rows].map((r) => `| ${r.join(" | ")} |`).join("\n");
const STAGE: Record<string, string> = { development: "разработка", holdout: "holdout" };

function render(r: any): string {
  const models = Object.entries<any>(r.lab.instruments).flatMap(([id, i]) =>
    Object.entries<any>(i.stages).flatMap(([stage, s]) =>
      Object.entries<any>(s.models).map(([name, m]) => [id, STAGE[stage]!, name, `${m.n} / ${m.nTotal}`, m.nEffective, pct(m.abstainRate), num(m.mae), num(m.brier), num(m.ece, 3), ...["0.5", "0.8", "0.9"].map((l) => pct(m.coverage?.[l]))]),
    ),
  );
  return `# Сквозной запуск исследовательского MVP

> **СИНТЕТИЧЕСКИЕ ДАННЫЕ**, случайное блуждание без сигнала. Отчёт показывает, что части работают вместе,
> и ничего не говорит о рынке. Это не прогноз и не рекомендация.

Снимок: \`asOf\` ${r.dataset.asOf}, \`receivedBy\` ${r.dataset.receivedBy}. Код: \`${r.run.commit.slice(0, 12)}\`${r.run.uncommittedChanges ? " с незакоммиченными правками" : ""}.
Данные \`${r.dataset.sha256.slice(0, 16)}\`, календари \`${r.dataset.calendarsSha256.slice(0, 16)}\`, настройки ядра \`${r.dataset.analyticsConfigSha256.slice(0, 16)}\`, конфигурация стенда \`${r.lab.configHash.slice(0, 16)}\`.

## Данные

${table(
  ["ряд", "частота", "календарь", "версий", "записано источником", "записано при получении", "восстановлено расчётом", "отзывов", "пропуски"],
  r.dataset.series.map((s: any) => [s.id, s.frequency, s.calendar, s.versions, s.recorded.source, s.recorded.received, s.reconstructed, s.withdrawals, s.missing.map((m: any) => m.date).join(", ") || "нет"]),
)}

«Восстановлено расчётом» — момент публикации посчитан по правилу «закрытие + задержка». Пересматривал ли источник
такие значения до первой загрузки, неизвестно: это реконструкция, а не записанная история.

## Отзыв и возврат значения

Ряд ${r.gate.series}, сессия ${r.gate.date}.

${table(
  ["asOf = receivedBy", "действующее значение", "версия", "повтор после всех загрузок"],
  r.gate.cutoffs.map((g: any) => [g.cutoff, g.value === null ? "нет значения" : g.value, `\`${g.ref}\``, g.replayIdentical ? "совпал" : "РАЗОШЁЛСЯ"]),
)}

## Аналитика на момент снимка

${r.analytics
  .map(
    (a: any) => `### ${a.instrument}

Опорная сессия ${a.anchorDate} (\`${a.anchorRef}\`), режим: ${a.regime.label ?? "не определён"}.

${table(["признак", "значение"], Object.entries<Measure>(a.features).map(([k, v]) => [`\`${k}\``, measure(v)]))}

Аналоги: ${a.analogs.status === "ok" ? `${a.analogs.coverage.selected}, медиана исхода за 7 дней ${pct(a.analogs.outcomes.median)} (все эпизоды: ${pct(a.analogs.baseline.median)})` : `отказ — ${a.analogs.reasons.map((x: any) => `${x.code}: ${x.detail}`).join("; ")}`}.`,
  )
  .join("\n\n")}

## Проверка на стенде

${table(["инструмент", "модель", "метрика", "вердикт", "основание"], Object.entries<any>(r.lab.instruments).flatMap(([id, i]) => Object.entries<any>(i.verdicts).flatMap(([m, v]) => Object.entries<any>(v).map(([metric, x]) => [id, m, metric, `\`${x.status}\``, x.reason]))))}

${table(["инструмент", "этап", "модель", "прогнозов / точек", "n эфф.", "отказы", "MAE", "Brier", "ECE", "покр. 50", "покр. 80", "покр. 90"], models)}

\`${PREDICTOR_NAME}\` — аналитическое ядро через мост, остальные — контрольные базовые модели. Вероятности у ядра нет,
поэтому Brier — прочерк; доля выросших аналогов лежит в журнале как \`raw_frequency\`.

${Object.entries<any>(r.lab.instruments)
  .map(([id, i]) => {
    const reasons = Object.entries<any>(i.stages).map(([s, x]) => `${STAGE[s]} — ${Object.entries(x.models[PREDICTOR_NAME].abstainReasons).map(([k, n]) => `${k}: ${String(n)}`).join(", ") || "нет"}`);
    return `- ${id}: точек ${i.samples}, исключено ${JSON.stringify(i.excluded)}; аудит утечек ${i.leakageAudit.passed ? "пройден" : "НЕ ПРОЙДЕН"} (моментов: ${i.leakageAudit.probes}). Отказы ядра: ${reasons.join("; ")}.`;
  })
  .join("\n")}

Каждый прогноз и отказ со ссылками на версии данных — в \`lab/forecasts.jsonl\`, полный отчёт стенда — \`lab/report.md\`.

## Как повторить

\`npm run research:demo\` — описание в docs/RESEARCH-PIPELINE.md. Node ${r.run.node}, Python ${r.run.python}, ${r.run.platform}, ${r.run.generatedAt}.
`;
}

main().catch((err: unknown) => {
  process.stderr.write(`${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`);
  process.exitCode = 1;
});

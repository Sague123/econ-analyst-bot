import { PREDICTOR_NAME } from "../pipeline/bridge.js";

/* eslint-disable @typescript-eslint/no-explicit-any -- отчёт собран из JSON стенда */

const num = (v: number | null | undefined, digits = 4) => (v === null || v === undefined ? "—" : v.toFixed(digits));
const pct = (v: number | null | undefined) => (v === null || v === undefined ? "—" : `${(v * 100).toFixed(1)}%`);
const table = (head: string[], rows: (string | number)[][]) => [head, head.map(() => "---"), ...rows].map((r) => `| ${r.join(" | ")} |`).join("\n");

const CLASS: Record<string, string> = {
  synthetic: "синтетика",
  reconstructed: "восстановлено расчётом",
  recorded: "записано в момент публикации или получения",
};
const VERDICT: Record<string, string> = {
  preliminary_dev_only: "предварительно лучше эталонов, holdout закрыт",
  not_proven: "прогнозная способность не доказана",
  insufficient_data: "мало данных",
  not_applicable: "не оценивается",
  suspect_leakage: "подозрение на утечку",
  invalid_leakage: "утечка: результат недействителен",
};

export function renderValidation(r: any): string {
  const synthetic = r.dataClass === "synthetic";
  const stage = (c: any) => c.stages.development;
  const out = [`# Проверка аналитического ядра: протокол ${r.protocol.id}`, ""];
  if (synthetic) out.push("> **СИНТЕТИЧЕСКИЕ ДАННЫЕ.** Файлы придуманы в формате источников. Отчёт показывает, что путь работает, и ничего не говорит о рынке.", "");
  out.push(
    `Протокол \`${r.protocol.sha256.slice(0, 16)}\`, записан ${r.protocol.frozenOn}. Holdout с ${r.holdout.start} **закрыт**: цен после границы нет в файлах проверки.`,
    `Состояние базы: \`${r.receivedBy}\`. Код: \`${r.run.commit.slice(0, 12)}\`${r.run.uncommittedChanges ? " с незакоммиченными правками" : ""}.`,
    "",
  );
  if (r.blockers.length > 0) {
    out.push("## Чего не хватает", "", table(["ряд", "роль", "причина"], r.blockers.map((b: any) => [b.series, b.role === "instrument" ? "инструмент" : "контекст", b.reason])), "");
    out.push("Числа вместо недостающих данных не подставляются. Как импортировать файлы — docs/DATA-SOURCES.md.", "");
  }
  if (r.cells.length === 0) return [...out, "Проверка не выполнена: нет ни одного инструмента с данными.", ""].join("\n");

  out.push(
    "## Вердикты",
    "",
    table(
      ["ряд", "горизонт, сессий", "модель", "метрика", "вердикт", "основание"],
      r.cells.flatMap((c: any) => Object.entries<any>(c.verdicts).flatMap(([m, v]) => Object.entries<any>(v).map(([metric, x]) => [c.instrument, c.horizonSessions, m, metric, VERDICT[x.status] ?? x.status, x.reason]))),
    ),
    "",
    `Поправка на множественные сравнения — на все проверки протокола, их ${r.cells[0].comparisons}. Вердикт «на holdout» здесь невозможен.`,
    "",
    "## Модели на своих точках",
    "",
    table(
      ["ряд", "h", "модель", "прогнозов / точек", "n эфф.", "отказы", "MAE", "верный знак", "Brier", "покр. 50", "покр. 80", "покр. 90"],
      r.cells.flatMap((c: any) =>
        Object.entries<any>(stage(c).models).map(([name, m]) => [c.instrument, c.horizonSessions, name, `${m.n} / ${m.n_total}`, m.n_effective, pct(m.abstain_rate), num(m.mae), pct(m.direction), num(m.brier), ...["0.5", "0.8", "0.9"].map((l) => pct(m.coverage?.[l]?.mean))]),
      ),
    ),
    "",
    `\`${PREDICTOR_NAME}\` — аналитическое ядро. Вероятности у него нет, поэтому Brier — прочерк: доля выросших аналогов пишется в журнал как \`raw_frequency\` и вероятностью не считается.`,
    "",
    "## Все модели на одинаковых точках",
    "",
    table(
      ["ряд", "h", "точек", "модель", "MAE", "верный знак"],
      r.cells.flatMap((c: any) => {
        const cell = stage(c).matched[PREDICTOR_NAME];
        return cell?.n ? Object.entries<any>(cell.models).map(([name, m]) => [c.instrument, c.horizonSessions, cell.n, name, num(m.mae), pct(m.direction)]) : [[c.instrument, c.horizonSessions, 0, "общих точек нет", "—", "—"]];
      }),
    ),
    "",
    "## Отказы ядра",
    "",
    ...r.cells.map((c: any) => `- ${c.name}: ${Object.entries(stage(c).models[PREDICTOR_NAME].abstain_reasons).map(([k, n]) => `${k} — ${String(n)}`).join(", ") || "нет"}. Исключённые точки: ${Object.entries(c.excluded).map(([k, n]) => `${k} — ${String(n)}`).join(", ") || "нет"}.`),
    "",
    "## Устойчивость ядра против исторической медианы",
    "",
    table(
      ["ряд", "h", "разрез", "n", "выигрыш MAE"],
      r.cells.flatMap((c: any) => {
        const s = stage(c).stability[PREDICTOR_NAME];
        return (["regime", "context", "year"] as const).flatMap((k) => Object.entries<any>(s[k]).map(([name, x]) => [c.instrument, c.horizonSessions, k === "context" ? `реальная ставка: ${name}` : name, x.n, pct(x.skill)]));
      }),
    ),
    "",
    "Положительное число — ошибка ядра меньше. Разрезы описательные: отдельной проверки значимости по ним нет.",
    "",
    "## Учебная симуляция издержек",
    "",
    "Не стратегия и не обещание доходности. Покупка на закрытии следующей сессии, если прогноз выше издержек на вход и выход.",
    "",
    table(
      ["ряд", "h", "правило", "итог", "макс. просадка", "сделок", "издержки", "б.п. за сторону"],
      r.cells.flatMap((c: any) => {
        const s = stage(c).simulation;
        return s ? Object.entries<any>(s.strategies).map(([name, x]) => [c.instrument, c.horizonSessions, name, pct(x.total_return), pct(x.max_drawdown), x.trades, pct(x.costs_paid), s.cost_bps_per_side]) : [];
      }),
    ),
    "",
    "## Происхождение данных",
    "",
    table(
      ["ряд", "источник", "версий", "записано источником", "записано при получении", "восстановлено", "отзывов", "пропусков", "файлов"],
      dedupe(r.datasets.flatMap((d: any) => d.series)).map((s: any) => [s.id, s.source, s.versions, s.recorded.source, s.recorded.received, s.reconstructed, s.withdrawals, s.missing.length, s.files.length]),
    ),
    "",
    ...Object.entries<any>(r.forecasts).map(([kind, f]) => `- ${CLASS[kind] ?? kind}: ${f.rows} точек, журнал \`${f.file}\``),
    "",
    "«Восстановлено» — момент публикации посчитан по правилу «закрытие + задержка», а пересматривал ли источник значение до импорта, неизвестно. Это не записанная история.",
    "",
    `Аудит утечек: ${r.cells.map((c: any) => `${c.name} — ${c.leakage_audit.passed ? "пройден" : "НЕ ПРОЙДЕН"}`).join("; ")}.`,
    "",
    `Повторить тот же расчёт: \`${r.run.command}\`. Хеши файлов, данных и настроек — в \`manifest.json\`.`,
    "",
  );
  return out.join("\n");
}

const dedupe = (series: any[]) => [...new Map(series.map((s) => [s.id, s])).values()];

/** Манифест: всё, что нужно, чтобы повторить и сверить прогон, без результатов. */
export const manifestOf = (r: any) => ({
  format: "econ-validation-manifest/1",
  dataClass: r.dataClass,
  run: r.run,
  protocol: r.protocol,
  holdout: r.holdout,
  receivedBy: r.receivedBy,
  blockers: r.blockers,
  datasets: r.datasets,
  forecasts: r.forecasts,
  cells: r.cells.map((c: any) => ({ name: c.name, datasetSha256: c.datasetSha256, coreConfigSha256: c.coreConfigSha256, labConfigHash: c.labConfigHash, models: c.models })),
});

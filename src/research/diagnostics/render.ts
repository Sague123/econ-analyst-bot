import { reasonText, type CellDiagnosis, type Diagnostics, type RegimeSlice } from "./analyze.js";

const pct = (v: number) => `${Math.round(v * 100)}%`;
const NAMES: Readonly<Record<string, string>> = { "BTCUSDT.SPOT.1D": "BTC", "SPX.PROXY.1D": "SPY" };
const pair = (c: Pick<CellDiagnosis, "instrument" | "horizonSessions">) => {
  const id = c.instrument.replace(/^SYN\./, "");
  return `${NAMES[id] ?? id}, ${c.horizonSessions} ${c.horizonSessions === 1 ? "сессия" : "сессий"}`;
};
const WORDS: Readonly<Record<string, string>> = { up: "рост", flat: "без тренда", down: "падение", low: "спокойно", normal: "обычно", high: "бурно", unknown: "не определено" };
const regime = (r: RegimeSlice) => `${r.regime.split("/").map((w) => WORDS[w] ?? w).join(", ")} (${pct(r.answered / r.points)})`;

function against(c: CellDiagnosis): string {
  const n = c.comparisons.length;
  if (n === 0) return "—";
  const count = (r: string) => c.comparisons.filter((x) => x.reading === r).length;
  if (count("worse")) return `хуже ${count("worse")} из ${n}`;
  return count("better") ? `точнее ${count("better")} из ${n}` : "разницы не видно";
}

/** Где ядро отвечало чаще и реже всего; состояния рынка короче 30 точек не показываем. */
function extremes(c: CellDiagnosis): readonly [string, string] {
  const xs = (c.refusals?.byRegime ?? []).filter((r) => r.points >= 30).sort((a, b) => b.answered / b.points - a.answered / a.points);
  return xs.length ? [regime(xs[0]!), regime(xs.at(-1)!)] : ["—", "—"];
}

/** Одна страница для человека: вывод, таблица, один вариант v2. Остальное — в JSON. */
export function renderDiagnostics(d: Diagnostics): string {
  const plan = d.comparisonPlan;
  const top = d.hypotheses.filter((h) => h.kind !== "model" || h.id === plan.first);
  const later = d.hypotheses.filter((h) => !top.includes(h));
  return [
    "# Диагностика прогона v1",
    "",
    d.dataClass === "synthetic" ? "**Тестовый режим: цены придуманы, о рынке отчёт ничего не говорит.**" : "**Настоящие данные. Файл не публиковать: на цены действует лицензия источника.**",
    "",
    `## ${d.summary.headline}`,
    "",
    ...d.summary.facts.map((f) => `- ${f}`),
    "",
    `**Что делать:** ${d.summary.next}`,
    "",
    "| Пара | Ответов | Против простых моделей | Вывод |",
    "| --- | --- | --- | --- |",
    ...d.cells.map((c) => `| ${pair(c)} | ${c.answers ? pct(c.answers.answeredShare) : "—"} | ${against(c)} | ${c.verdict.text} |`),
    "",
    "Сравнение — на датах, где ответили обе модели. «Хуже» и «точнее» — разница больше погрешности, но без поправки на число проверок. Это не вердикт.",
    "",
    "## Что попробовать",
    "",
    "Это предположения: ничего не запущено, протокол v1 не изменён.",
    "",
    ...(top.length ? [] : ["По правилам диагностики менять нечего.", ""]),
    ...top.flatMap((h) => [
      `### ${h.id}. ${h.title}`,
      "",
      `- **Почему:** ${h.because}`,
      `- **Что изменить:** ${h.change}`,
      `- **Отбросить, если:** ${h.rejectIf}`,
      `- **Где:** ${h.cells.length === d.cells.length ? "все пары" : d.cells.filter((c) => h.cells.includes(c.name)).map(pair).join("; ")}`,
      "",
    ]),
    ...(later.length ? [`**Отложены:** ${later.map((h) => `${h.id} — ${h.title.charAt(0).toLowerCase()}${h.title.slice(1)}`).join("; ")}. Каждый новый вариант ужесточает порог для всех.`, ""] : []),
    "## Как сравнивать v2",
    "",
    ...(plan.first
      ? [
          `- **Вариант:** ${plan.first}, один.`,
          `- **До запуска:** ${plan.requires.join("; ")}.`,
          `- **Одинаково для v1 и v2:** ${plan.sameFor.join("; ")}.`,
          `- **Метрика:** ${plan.primaryMetric}.`,
          `- **Ограничения:** ${plan.guards.join("; ")}.`,
          `- **Принять, если:** ${plan.acceptIf}.`,
          `- **Остановиться, если:** ${plan.stopIf}.`,
          "",
          ...plan.limits,
        ]
      : ["Сравнивать нечего: диагностика не предложила вариант модели."]),
    "",
    "## Подробности",
    "",
    "| Пара | Главная причина отказа | Чаще всего отвечало | Реже всего отвечало |",
    "| --- | --- | --- | --- |",
    ...d.cells.map((c) => `| ${pair(c)} | ${c.refusals?.main ? reasonText(c.refusals.main) : "—"} | ${extremes(c).join(" | ")} |`),
    "",
    `В скобках — доля ответов. Holdout с ${d.holdout.start} закрыт. Все числа — в \`diagnostics.json\`.`,
    "",
  ].join("\n");
}

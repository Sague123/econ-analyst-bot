import { COMPARISONS_PER_CELL, type Protocol } from "../validation/protocol.js";
import { hypotheses, comparisonPlan, type Hypothesis, type ComparisonPlan } from "./hypotheses.js";
import { RULES_VERSION } from "./rules.js";

/**
 * Диагностика готового прогона: почему ядро отказывалось и что видно там, где оно ответило.
 * Только чтение report.json и журнала. Вердикт v1 не пересматривается, модели не запускаются.
 */

/* eslint-disable @typescript-eslint/no-explicit-any -- журнал и отчёт стенда — JSON без типов */

const CORE = "ts_analogs";

export type VerdictCode = "no_data" | "check_data" | "too_many_refusals" | "too_few_outcomes" | "not_proven" | "validation_only";
/** Что говорит интервал неопределённости на общих точках. Это описание, а не вердикт. */
export type Reading = "better" | "worse" | "unclear";

export interface Quartiles {
  readonly n: number;
  readonly p25: number;
  readonly median: number;
  readonly p75: number;
}

export interface RegimeSlice {
  readonly regime: string;
  readonly points: number;
  readonly share: number;
  readonly answered: number;
  readonly refusals: Readonly<Record<string, number>>;
  readonly regimeMatch: Quartiles | null;
}

export interface BaselineComparison {
  readonly baseline: string;
  readonly points: number;
  readonly coreMae: number;
  readonly baselineMae: number;
  /** Доля, на которую ошибка ядра меньше ошибки эталона; меньше нуля — ядро хуже. */
  readonly skill: number;
  readonly skillLow: number;
  readonly skillHigh: number;
  readonly reading: Reading;
}

export interface CellDiagnosis {
  readonly name: string;
  readonly instrument: string;
  readonly horizonSessions: number;
  readonly verdict: { readonly code: VerdictCode; readonly v1Status: string | null; readonly v1Reason: string | null; readonly text: string; readonly next: string };
  readonly answers: {
    readonly points: number;
    readonly answered: number;
    readonly answeredShare: number;
    readonly independentOutcomes: number;
    readonly requiredOutcomes: number;
    readonly requiredAnsweredShare: number;
  } | null;
  readonly refusals: {
    readonly total: number;
    readonly main: string | null;
    readonly byReason: readonly { readonly code: string; readonly count: number; readonly shareOfPoints: number }[];
    readonly byRegime: readonly RegimeSlice[];
    readonly regimeMatch: Quartiles | null;
    readonly requiredRegimeMatch: number;
    readonly analogsFoundWhenRefused: Quartiles | null;
    readonly analogsUsedWhenAnswered: Quartiles | null;
    readonly requiredAnalogs: number;
    /** Ошибка исторической медианы там, где ядро ответило, и там, где отказалось. */
    readonly usualErrorAnswered: number | null;
    readonly usualErrorRefused: number | null;
  } | null;
  readonly comparisons: readonly BaselineComparison[];
  readonly interval80: { readonly share: number; readonly low: number; readonly high: number; readonly nominalInside: boolean } | null;
  readonly otherModels: readonly { readonly model: string; readonly answeredShare: number; readonly refusals: Readonly<Record<string, number>> }[];
}

export interface Diagnostics {
  readonly format: "econ-validation-diagnostics/1";
  readonly rulesVersion: string;
  readonly dataClass: "synthetic" | "real";
  readonly source: { readonly reportSha256: string; readonly forecasts: Readonly<Record<string, string>>; readonly protocolId: string; readonly protocolSha256: string };
  readonly holdout: { readonly start: string; readonly opened: false };
  readonly summary: { readonly headline: string; readonly facts: readonly string[]; readonly next: string; readonly verdicts: Readonly<Partial<Record<VerdictCode, number>>> };
  readonly cells: readonly CellDiagnosis[];
  readonly hypotheses: readonly Hypothesis[];
  readonly comparisonPlan: ComparisonPlan;
}

export interface DiagnosticsInput {
  readonly report: any;
  readonly rows: readonly any[];
  readonly protocol: Protocol;
  readonly reportSha256: string;
  readonly forecastSha256: Readonly<Record<string, string>>;
}

export class DiagnosticsError extends Error {
  override name = "DiagnosticsError";
}

const mean = (xs: readonly number[]) => (xs.length ? xs.reduce((s, x) => s + x, 0) / xs.length : null);

export function quartiles(values: readonly number[]): Quartiles | null {
  if (values.length === 0) return null;
  const xs = [...values].sort((a, b) => a - b);
  const at = (q: number) => {
    const i = (xs.length - 1) * q;
    const low = Math.floor(i);
    return xs[low]! + (xs[Math.ceil(i)]! - xs[low]!) * (i - low);
  };
  return { n: xs.length, p25: at(0.25), median: at(0.5), p75: at(0.75) };
}

function tally(codes: Iterable<string>): Record<string, number> {
  const out = new Map<string, number>();
  for (const c of codes) out.set(c, (out.get(c) ?? 0) + 1);
  return Object.fromEntries([...out].sort(([a, x], [b, y]) => y - x || (a < b ? -1 : 1)));
}

/** Числа отказа ядро пишет только в текст причины. Текст изменился — ошибка, а не тихий пропуск. */
function detail(forecast: any, code: string, pattern: RegExp): number[] {
  const reason = forecast.meta?.reasons?.find((r: any) => r.code === code);
  if (!reason) return [];
  const match = pattern.exec(reason.detail);
  if (!match) throw new DiagnosticsError(`причина ${code}: не удалось прочитать число из «${reason.detail}»`);
  return [Number(match[1])];
}
const matchShares = (fs: readonly any[]) => fs.flatMap((f) => detail(f, "regime_mismatch", /доля аналогов ([\d.]+)/));
const foundCounts = (fs: readonly any[]) => fs.flatMap((f) => detail(f, "insufficient_analogs", /: (\d+), нужно/));

const refused = (f: any): boolean => typeof f.abstain_reason === "string";
const pct = (v: number) => `${Math.round(v * 100)}%`;

const VERDICTS: Record<VerdictCode, { text: string; next: string }> = {
  no_data: { text: "Нет данных: пара не рассчитана.", next: "Импортировать недостающий ряд и повторить v1." },
  check_data: { text: "Результату верить нельзя: проверка на утечку не пройдена.", next: "Искать ошибку в данных или модели. Гипотезы v2 по этой паре не строить." },
  too_many_refusals: { text: "Оценить нельзя: ядро слишком часто отказывалось.", next: "Показывать обычный исторический диапазон. Если продолжать с ядром — один вариант v2 по новому протоколу. Пороги v1 не менять." },
  too_few_outcomes: { text: "Оценить нельзя: мало независимых исходов.", next: "Нужна более длинная история или вывод «данных не хватает»." },
  not_proven: { text: "Преимущество не доказано.", next: "Пользоваться обычным историческим диапазоном. Ядро проверять только по новому протоколу." },
  validation_only: { text: "Преимущество есть только на validation. Holdout закрыт, итогового подтверждения нет.", next: "Ничего не менять в модели. Решение об открытии holdout — за Максимом." },
};

function verdictCode(status: string, model: any, minOutcomes: number, maxAbstain: number): VerdictCode {
  switch (status) {
    case "preliminary_dev_only":
      return "validation_only";
    case "not_proven":
      return "not_proven";
    case "insufficient_data":
      return model.n_effective < minOutcomes && model.abstain_rate <= maxAbstain ? "too_few_outcomes" : "too_many_refusals";
    case "suspect_leakage":
    case "invalid_leakage":
      return "check_data";
    default:
      throw new DiagnosticsError(`неизвестный вердикт v1: ${status}`);
  }
}

function diagnoseCell(cell: any, rows: readonly any[], protocol: Protocol): CellDiagnosis {
  const dev = cell.stages.development;
  const model = dev.models[CORE];
  const horizon = protocol.horizons.find((h) => h.sessions === cell.horizonSessions);
  if (!horizon) throw new DiagnosticsError(`${cell.name}: горизонта нет в протоколе`);
  const mismatch = (what: string) => new DiagnosticsError(`${cell.name}: ${what} — журнал и отчёт не от одного запуска`);

  const core = rows.map((r) => r.forecasts[CORE]);
  const answered = rows.filter((r) => !refused(r.forecasts[CORE]));
  const refusedRows = rows.filter((r) => refused(r.forecasts[CORE]));
  const refusedCore = core.filter(refused);
  if (rows.length !== model.n_total || answered.length !== (model.n ?? 0)) throw mismatch("не сходится число точек");
  const reasons = tally(refusedCore.map((f) => f.abstain_reason));

  const byRegime = Object.keys(tally(core.map((f) => f.meta?.regime ?? "unknown"))).map((regime): RegimeSlice => {
    const own = core.filter((f) => (f.meta?.regime ?? "unknown") === regime);
    const no = own.filter(refused);
    return {
      regime,
      points: own.length,
      share: own.length / rows.length,
      answered: own.length - no.length,
      refusals: tally(no.map((f) => f.abstain_reason)),
      regimeMatch: quartiles(matchShares(no)),
    };
  });

  const error = (r: any, m: string) => Math.abs(r.forecasts[m].point - r.target);
  const comparisons = Object.entries<any>(dev.comparisons[CORE] ?? {}).flatMap(([baseline, c]): BaselineComparison[] => {
    if (!c.mae) return [];
    const both = answered.filter((r) => typeof r.forecasts[CORE].point === "number" && typeof r.forecasts[baseline].point === "number");
    const coreMae = mean(both.map((r) => error(r, CORE)));
    const baselineMae = mean(both.map((r) => error(r, baseline)));
    if (coreMae === null || !baselineMae || both.length !== c.n || Math.abs(1 - coreMae / baselineMae - c.mae.skill) > 1e-6) throw mismatch(`не сходится сравнение с ${baseline}`);
    const { ci_low, ci_high } = c.mae.loss_reduction;
    return [{
      baseline,
      points: both.length,
      coreMae,
      baselineMae,
      skill: c.mae.skill,
      skillLow: ci_low / baselineMae,
      skillHigh: ci_high / baselineMae,
      reading: ci_low > 0 ? "better" : ci_high < 0 ? "worse" : "unclear",
    }];
  });

  const usual = (xs: readonly any[]) => mean(xs.filter((r) => typeof r.forecasts.historical_median?.point === "number").map((r) => error(r, "historical_median")));
  const v1 = cell.verdicts[CORE].mae;
  const code = cell.leakage_audit.passed ? verdictCode(v1.status, model, horizon.minEffectiveN, Number(protocol.lab.max_abstain_rate)) : "check_data";
  const band = model.coverage?.["0.8"];
  const analogs = protocol.core.analogs!;
  return {
    name: cell.name,
    instrument: cell.instrument,
    horizonSessions: cell.horizonSessions,
    verdict: { code, v1Status: v1.status, v1Reason: v1.reason, ...VERDICTS[code] },
    answers: {
      points: rows.length,
      answered: answered.length,
      answeredShare: answered.length / rows.length,
      independentOutcomes: model.n_effective,
      requiredOutcomes: horizon.minEffectiveN,
      requiredAnsweredShare: 1 - Number(protocol.lab.max_abstain_rate),
    },
    refusals: {
      total: refusedRows.length,
      main: Object.keys(reasons)[0] ?? null,
      byReason: Object.entries(reasons).map(([c, count]) => ({ code: c, count, shareOfPoints: count / rows.length })),
      byRegime,
      regimeMatch: quartiles(matchShares(refusedCore)),
      requiredRegimeMatch: analogs.minRegimeMatchShare!,
      analogsFoundWhenRefused: quartiles(foundCounts(refusedCore)),
      analogsUsedWhenAnswered: quartiles(answered.map((r) => r.forecasts[CORE].meta.analogs.length)),
      requiredAnalogs: analogs.minAnalogs!,
      usualErrorAnswered: usual(answered),
      usualErrorRefused: usual(refusedRows),
    },
    comparisons,
    interval80: band ? { share: band.mean, low: band.ci_low, high: band.ci_high, nominalInside: band.ci_low <= 0.8 && 0.8 <= band.ci_high } : null,
    otherModels: Object.keys(cell.models)
      .filter((m) => m !== CORE)
      .sort()
      .map((m) => {
        const no = rows.map((r) => r.forecasts[m]).filter(refused);
        return { model: m, answeredShare: 1 - no.length / rows.length, refusals: tally(no.map((f) => f.abstain_reason)) };
      }),
  };
}

function missingCell(instrument: string, horizonSessions: number, blockers: readonly any[]): CellDiagnosis {
  const reason = blockers.find((b) => b.series === instrument)?.reason ?? null;
  return {
    name: `${instrument}-h${horizonSessions}`,
    instrument,
    horizonSessions,
    verdict: { code: "no_data", v1Status: null, v1Reason: reason, ...VERDICTS.no_data },
    answers: null,
    refusals: null,
    comparisons: [],
    interval80: null,
    otherModels: [],
  };
}

export const REASON_TEXT: Readonly<Record<string, string>> = {
  regime_mismatch: "похожие дни были при другом состоянии рынка",
  insufficient_analogs: "мало похожих дней",
  insufficient_scaling_sample: "короткая история",
  no_recent_observation: "нет свежей цены",
  current_features_unavailable: "не хватает данных для признаков",
  current_regime_unknown: "состояние рынка не определено",
  degenerate_scaling: "признаки не меняются",
  out_of_distribution: "ситуация вне обучающей истории",
};
export const reasonText = (code: string) => code.split("+").map((c) => REASON_TEXT[c] ?? c).join(" и ");

function summarize(cells: readonly CellDiagnosis[]): Diagnostics["summary"] {
  const verdicts = tally(cells.map((c) => c.verdict.code)) as Partial<Record<VerdictCode, number>>;
  const n = cells.length;
  const count = (c: VerdictCode) => verdicts[c] ?? 0;
  const order: readonly [VerdictCode, string][] = [
    ["check_data", "Сначала проверить данные: возможна утечка"],
    ["validation_only", "Преимущество видно только на validation"],
    ["not_proven", "Преимущество не доказано"],
    ["too_many_refusals", "Оценить ядро нельзя: слишком много отказов"],
    ["too_few_outcomes", "Оценить ядро нельзя: мало независимых исходов"],
    ["no_data", "Нет данных"],
  ];
  const [code, title] = order.find(([c]) => count(c) > 0) ?? ["no_data", "Нет данных"];
  const facts: string[] = [];
  const done = cells.filter((c) => c.answers && c.refusals);
  const points = done.reduce((s, c) => s + c.answers!.points, 0);
  if (points > 0) {
    const shares = done.map((c) => c.answers!.answeredShare);
    const [low, high] = [pct(Math.min(...shares)), pct(Math.max(...shares))];
    facts.push(low === high ? `Ядро ответило в ${low} случаев.` : `Ядро ответило в ${low.slice(0, -1)}–${high} случаев, в зависимости от пары.`);
    const all = new Map<string, number>();
    for (const r of done.flatMap((c) => c.refusals!.byReason)) all.set(r.code, (all.get(r.code) ?? 0) + r.count);
    const total = [...all.values()].reduce((s, x) => s + x, 0);
    const top = [...all].sort(([a, x], [b, y]) => y - x || (a < b ? -1 : 1))[0];
    if (top) facts.push(`Главная причина отказов: ${reasonText(top[0])} (${pct(top[1] / total)} отказов).`);
    const readable = done.filter((c) => c.verdict.code !== "check_data" && c.comparisons.length > 0);
    const allBetter = readable.filter((c) => c.comparisons.every((x) => x.reading === "better")).length;
    const worse = readable.filter((c) => c.comparisons.some((x) => x.reading === "worse")).length;
    facts.push(
      allBetter > 0
        ? `Там, где ядро ответило, оно точнее всех простых моделей в ${allBetter} из ${readable.length} пар. Без поправки на число проверок это ещё не доказательство.`
        : `Там, где ядро ответило, оно ни в одной паре не точнее всех простых моделей${worse ? `, а в ${worse} из ${readable.length} уступает хотя бы одной` : ""}. Поэтому меньше отказов — это больше ответов, но не обязательно лучшие прогнозы.`,
    );
  }
  return { headline: `${title} — ${count(code)} из ${n} пар.`, facts, next: VERDICTS[code].next, verdicts };
}

export function diagnose({ report, rows, protocol, reportSha256, forecastSha256 }: DiagnosticsInput): Diagnostics {
  if (report.format !== "econ-validation-report/1") throw new DiagnosticsError("неизвестный формат отчёта");
  if (report.holdout.opened !== false) throw new DiagnosticsError("holdout открыт: диагностика работает только на периоде разработки");
  if (report.protocol.sha256 !== protocol.sha256 || report.holdout.start !== protocol.holdoutStart) throw new DiagnosticsError("отчёт посчитан по другому протоколу");
  const boundary = Date.parse(report.holdout.start);
  for (const r of rows) {
    if (r.stage !== "development" || !(Date.parse(r.as_of) < boundary) || !(Date.parse(r.label_known_at) <= boundary)) {
      throw new DiagnosticsError(`${r.instrument} ${r.as_of}: точка вне периода разработки`);
    }
    if ((r.evidence === "synthetic") !== (report.dataClass === "synthetic")) throw new DiagnosticsError(`${r.instrument} ${r.as_of}: класс данных не совпадает с отчётом`);
  }
  const prefix = report.dataClass === "synthetic" ? "SYN." : "";
  const groups = new Map<string, any[]>();
  for (const r of rows) {
    const key = `${r.instrument}-h${r.horizon_sessions}`;
    const group = groups.get(key);
    if (group) group.push(r);
    else groups.set(key, [r]);
  }
  const planned = protocol.instruments.flatMap((i) => protocol.horizons.map((h) => ({ instrument: prefix + i.series, sessions: h.sessions })));
  const cells = planned.map(({ instrument, sessions }) => {
    const cell = report.cells.find((c: any) => c.instrument === instrument && c.horizonSessions === sessions);
    return cell ? diagnoseCell(cell, groups.get(`${instrument}-h${sessions}`) ?? [], protocol) : missingCell(instrument, sessions, report.blockers);
  });
  if (report.cells.length !== cells.filter((c) => c.answers).length) throw new DiagnosticsError("в отчёте есть пары, которых нет в протоколе");
  const found = hypotheses(cells);
  return {
    format: "econ-validation-diagnostics/1",
    rulesVersion: RULES_VERSION,
    dataClass: report.dataClass,
    source: { reportSha256, forecasts: forecastSha256, protocolId: protocol.id, protocolSha256: protocol.sha256 },
    holdout: { start: report.holdout.start, opened: false },
    summary: summarize(cells),
    cells,
    hypotheses: found,
    comparisonPlan: comparisonPlan(protocol, cells, found, protocol.instruments.length * protocol.horizons.length * COMPARISONS_PER_CELL),
  };
}

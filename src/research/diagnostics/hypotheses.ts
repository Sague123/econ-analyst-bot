import type { Protocol } from "../validation/protocol.js";
import type { CellDiagnosis } from "./analyze.js";
import { RULES } from "./rules.js";

/**
 * Темы для v2 по фиксированным правилам. Диагностика видела тот же период, что и v1, поэтому каждая
 * запись — предположение. Чисел для новых порогов здесь нет: их задают в протоколе v2 до расчёта.
 */
export interface Hypothesis {
  readonly id: string;
  readonly title: string;
  /** model — новый вариант модели; product — что показывать; data — исправить до любых сравнений. */
  readonly kind: "model" | "product" | "data";
  /** Чем проверять вариант модели; у остальных null. */
  readonly metric: "mae" | "coverage80" | null;
  readonly cells: readonly string[];
  readonly because: string;
  readonly change: string;
  readonly unchanged: string;
  readonly rejectIf: string;
}

export interface ComparisonPlan {
  readonly status: "draft";
  readonly requires: readonly string[];
  /** Один вариант за раз: каждый следующий ужесточает порог для всех. */
  readonly first: string | null;
  readonly later: readonly string[];
  readonly sameFor: readonly string[];
  readonly primaryMetric: string;
  readonly guards: readonly string[];
  readonly comparisonsV1: number;
  readonly comparisonsAdded: number;
  readonly pThreshold: number;
  readonly acceptIf: string;
  readonly stopIf: string;
  readonly limits: readonly string[];
}

const DATA_REASONS = ["no_recent_observation", "current_features_unavailable", "degenerate_scaling"];
const HISTORY_REASONS = ["insufficient_scaling_sample", "current_regime_unknown"];

const pct = (v: number) => `${Math.round(v * 100)}%`;
const range = (xs: readonly number[], f: (v: number) => string) => {
  const [low, high] = [f(Math.min(...xs)), f(Math.max(...xs))];
  return low === high ? low : `${low.replace(/%$/, "")}–${high}`;
};
/** Доля точек, потерянных по любой из причин. Отказ с двумя причинами считается один раз. */
const lost = (c: CellDiagnosis, codes: readonly string[]) =>
  (c.refusals?.byReason ?? []).filter((r) => r.code.split("+").some((x) => codes.includes(x))).reduce((s, r) => s + r.shareOfPoints, 0);

export function hypotheses(all: readonly CellDiagnosis[]): Hypothesis[] {
  const cells = all.filter((c) => c.answers !== null && c.verdict.code !== "check_data");
  const out: Hypothesis[] = [];
  const add = (hit: readonly CellDiagnosis[], h: Omit<Hypothesis, "cells" | "because">, because: () => string) => {
    if (hit.length) out.push({ ...h, cells: hit.map((c) => c.name), because: because() });
  };

  const data = cells.filter((c) => lost(c, DATA_REASONS) >= RULES.dataProblemShare);
  add(data, {
    id: "D1",
    title: "Сначала исправить пропуски в данных",
    kind: "data",
    metric: null,
    change: "Найти, каких цен не хватало, и повторить v1 на исправленных данных.",
    unchanged: "Протокол v1 и модель.",
    rejectIf: "Пропуски законны: в эти дни торгов не было.",
  }, () => `Из-за пропусков потеряно ${range(data.map((c) => lost(c, DATA_REASONS)), pct)} точек.`);

  const history = cells.filter((c) => lost(c, HISTORY_REASONS) >= RULES.materialRefusalShare);
  add(history, {
    id: "D2",
    title: "Не хватает длины истории",
    kind: "data",
    metric: null,
    change: "Добавить более раннюю историю из того же источника или начать проверку позже.",
    unchanged: "Требования к минимальной истории.",
    rejectIf: "Более ранней истории у источника нет.",
  }, () => `Из-за короткой истории потеряно ${range(history.map((c) => lost(c, HISTORY_REASONS)), pct)} точек.`);

  const regime = cells.filter((c) => lost(c, ["regime_mismatch"]) >= RULES.materialRefusalShare);
  const regimeWhy = () =>
    `Ядро нашло похожие дни, но отказалось в ${range(regime.map((c) => lost(c, ["regime_mismatch"])), pct)} точек: в том же состоянии рынка была только часть из них — обычно ${range(regime.map((c) => c.refusals!.regimeMatch!.median), pct)} при требовании ${pct(regime[0]!.refusals!.requiredRegimeMatch)}.`;
  add(regime, {
    id: "M1",
    title: "Искать похожие дни сразу в том же состоянии рынка",
    kind: "model",
    metric: "mae",
    change: "Сначала оставить дни с тем же состоянием рынка, потом выбирать ближайшие. Сейчас состояние проверяется после отбора.",
    unchanged: "Признаки, расстояние, минимум аналогов.",
    rejectIf: "Аналогов в одном состоянии не хватает и отказов не становится меньше, или ошибка не ниже простых моделей.",
  }, regimeWhy);
  add(regime, {
    id: "M2",
    title: "Не отказываться из-за состояния рынка",
    kind: "model",
    metric: "mae",
    change: "Убрать проверку состояния из условий отказа и показывать совпадение как пометку к прогнозу. Это замена M1, а не добавление к нему.",
    unchanged: "Признаки, расстояние, минимум аналогов.",
    rejectIf: "На точках, где v1 отказывался, ошибка не ниже простых моделей.",
  }, regimeWhy);

  const few = cells.filter((c) => lost(c, ["insufficient_analogs"]) >= RULES.materialRefusalShare && c.refusals!.analogsFoundWhenRefused);
  const found = (c: CellDiagnosis) => c.refusals!.analogsFoundWhenRefused!.median;
  const isRare = (c: CellDiagnosis) => found(c) < c.refusals!.requiredAnalogs * RULES.rareSituationShare;
  const [rare, short] = [few.filter(isRare), few.filter((c) => !isRare(c))];
  add(short, {
    id: "M3",
    title: "Сравнивать дни по меньшему числу признаков",
    kind: "model",
    metric: "mae",
    change: "Сократить шесть пересекающихся признаков до трёх: движение, колебания, просадка. Состав записать до расчёта.",
    unchanged: "Предел расстояния и минимум аналогов.",
    rejectIf: "Аналогов больше, а ошибка не ниже простых моделей: значит, похожесть стала формальной.",
  }, () => `До минимума не хватает немного: обычно найдено ${range(short.map(found), (v) => String(Math.round(v)))} из ${short[0]!.refusals!.requiredAnalogs}.`);
  add(rare, {
    id: "P1",
    title: "Оставить отказ в редких ситуациях",
    kind: "product",
    metric: null,
    change: "Модель не менять. Вместо кода причины писать: «таких дней в истории почти не было».",
    unchanged: "Условия отказа.",
    rejectIf: "Более длинная история даёт нужное число аналогов.",
  }, () => `Похожих дней почти нет: обычно найдено ${range(rare.map(found), (v) => String(Math.round(v)))} из ${rare[0]!.refusals!.requiredAnalogs}.`);

  const silent = cells.filter((c) => c.verdict.code === "too_many_refusals");
  add(silent, {
    id: "P2",
    title: "При отказе показывать обычный исторический диапазон",
    kind: "product",
    metric: null,
    change: "Вместо пустого ответа давать историческую медиану и диапазон с пометкой «обычный диапазон, похожих дней не нашлось». Точность ядра по-прежнему считать без этих точек.",
    unchanged: "Модель и её метрики.",
    rejectIf: "Диапазон на точках отказа заметно расходится с обещанной долей попаданий.",
  }, () => `Ядро молчит в ${range(silent.map((c) => 1 - c.answers!.answeredShare), pct)} случаев.`);

  // Вариант не меняет число отказов, поэтому там, где их слишком много, порог протокола он не пройдёт.
  const weak = cells.filter((c) => c.verdict.code === "not_proven" && c.comparisons.some((x) => x.baseline === "historical_median" && x.reading !== "better"));
  add(weak, {
    id: "M4",
    title: "Прижимать прогноз ядра к исторической медиане",
    kind: "model",
    metric: "mae",
    change: "Брать середину между медианой аналогов и исторической медианой. Вес записать до расчёта и не подбирать.",
    unchanged: "Отбор аналогов и условия отказа.",
    rejectIf: "Ошибка не ниже исторической медианы: значит, аналоги ничего к ней не добавляют.",
  }, () => {
    const worse = weak.filter((c) => c.comparisons.some((x) => x.baseline === "historical_median" && x.reading === "worse")).length;
    return `Ядро не точнее исторической медианы на общих точках в ${weak.length} из ${cells.length} пар${worse ? `, в ${worse} из них хуже неё` : ""}.`;
  });

  const bands = cells.filter((c) => c.interval80 && !c.interval80.nominalInside);
  add(bands, {
    id: "M5",
    title: "Поправить ширину диапазона по прошлым ошибкам",
    kind: "model",
    metric: "coverage80",
    change: "Менять ширину по ошибкам прошлых окон обучения, не заглядывая в проверяемое окно.",
    unchanged: "Точка прогноза и условия отказа.",
    rejectIf: "Попадания в диапазон 80% не становятся ближе к 80%.",
  }, () => `В диапазон 80% попало ${range(bands.map((c) => c.interval80!.share), pct)} исходов, и расхождение больше погрешности.`);

  return out;
}

export function comparisonPlan(protocol: Protocol, cells: readonly CellDiagnosis[], found: readonly Hypothesis[], comparisonsV1: number): ComparisonPlan {
  // Первым идёт вариант, который затрагивает больше пар; при равенстве — раньше записанный.
  const variants = found.filter((h) => h.metric === "mae").sort((a, b) => b.cells.length - a.cells.length);
  const first = variants[0]?.id ?? null;
  const comparisonsAdded = first ? cells.length : 0;
  return {
    status: "draft",
    requires: ["Максим подтверждает вариант", "новый файл протокола v2 с закреплённым хешем до первого расчёта", "протокол v1 остаётся без изменений"],
    first,
    later: found.filter((h) => h.kind === "model" && h.id !== first).map((h) => h.id),
    sameFor: ["версия данных", "границы окон, purge и embargo", "простые модели", "точки сравнения", "граница holdout"],
    primaryMetric: "MAE на общих точках против каждой простой модели; один вариант, без сочетаний",
    guards: [
      `доля ответов не ниже ${pct(1 - Number(protocol.lab.max_abstain_rate))}`,
      "попадания в диапазон 80% не хуже, чем у v1",
      "отдельно: точки, где v1 ответил, и точки, где отказался",
      "аудит утечек пройден",
    ],
    comparisonsV1,
    comparisonsAdded,
    pThreshold: Number(protocol.lab.alpha) / Math.max(1, comparisonsV1 + comparisonsAdded),
    acceptIf: "вариант точнее всех простых моделей с поправкой на все проверки и проходит все ограничения",
    stopIf: "вариант не прошёл, а следующий Максим не выбрал: аналоги в прогноз не брать, оставить обычный исторический диапазон",
    limits: [
      "Гипотезы найдены на том же периоде, поэтому успех v2 на нём — предварительный.",
      "Подтвердить его может только однократное открытие holdout по решению Максима или новые данные.",
    ],
  };
}

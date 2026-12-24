import { h, select, empty, openDialog, definitions, tooltip, ret, pct, num, moment, day, DASH, SEGMENT_NAMES } from "../dom.js";
import { filterRows, modelMetrics, compare, LEVELS } from "../lib/metrics.js";
import { forecastChart, errorChart } from "../charts.js";

const horizonName = ({ value, unit }) => (unit === "sessions" ? `${value} сесс.` : `${value} дн. (календарных)`);
const SORTS = { date: "новые сначала", error: "крупные ошибки сначала", refused: "только отказы" };

function pick(state, experiments) {
  const experiment = experiments.find((e) => e.id === state.experiment) ?? experiments[0];
  state.experiment = experiment.id;
  if (!experiment.models.some((m) => m.id === state.model)) {
    state.model = (experiment.models.find((m) => !m.baseline) ?? experiment.models[0]).id;
  }
  if (state.instrument !== "all" && !experiment.instruments.some((i) => i.id === state.instrument)) state.instrument = "all";
  return experiment;
}

/** Горизонты 1/5/20 сессий доступны, только если есть прогон с таким горизонтом. */
function horizonOptions(experiments, current) {
  const fixed = [1, 5, 20].map((value) => {
    const e = experiments.find((x) => x.horizon.unit === "sessions" && x.horizon.value === value);
    return e ? [e.id, `${value} сесс.`] : [`none-${value}`, `${value} сесс. — нет прогона`, true];
  });
  const other = experiments.filter((e) => !(e.horizon.unit === "sessions" && [1, 5, 20].includes(e.horizon.value)));
  const options = [...fixed, ...other.map((e) => [e.id, horizonName(e.horizon)])];
  if (!options.some(([id]) => id === current.id)) options.push([current.id, horizonName(current.horizon)]);
  return options;
}

function tile(label, value, note, help) {
  const node = h(
    "div",
    { class: "card tile" },
    h("div", { class: "label" }, label),
    h("div", { class: value === DASH ? "value na" : "value" }, value === DASH ? "недоступно" : value),
    h("div", { class: "note" }, note),
  );
  return help ? tooltip(node, help) : node;
}

function detail(experiment, row, modelId) {
  const f = row.forecasts[modelId];
  const model = experiment.models.find((m) => m.id === modelId);
  const meta = f?.meta ?? {};
  const ok = f?.status === "ok";
  openDialog(
    `${row.instrument} · ${day(row.asOf)}`,
    definitions([
      ["Модель и версия", `${model.id} · ${model.version}`],
      ["Момент прогноза", moment(row.asOf)],
      ["Исход известен", moment(row.knownAt)],
      ["Горизонт", horizonName(experiment.horizon)],
      ["Прогноз (лог ×100)", ok ? ret(f.point) : "нет: отказ"],
      ["Факт (лог ×100)", ret(row.actual)],
      ["Абсолютная ошибка", ok ? ret(Math.abs(f.point - row.actual), false) : DASH],
      ["Интервалы", ok ? f.intervals.map((i) => `${i.level * 100}%: ${ret(i.low)} … ${ret(i.high)}`).join(";  ") : DASH],
      ["Режим", meta.regime ?? "не записан в ledger"],
      ["Причина отказа", ok ? DASH : f ? f.reason : "модель не считалась"],
      ...(meta.reasons ? [["Пояснения", meta.reasons.map((r) => `${r.code}: ${r.detail}`).join("; ")]] : []),
      ["p роста", model.calibrated && ok ? num(f.pUp) : "не показывается: не калибрована"],
      ["Класс данных", `${experiment.dataClass} — ${experiment.dataClassNote}`],
      ["Опорная версия", meta.anchor_ref ?? "не записана"],
      ["Граница фолда", moment(row.foldCutoff)],
      ["Хеш данных", experiment.run.dataSha256 ?? DASH],
      ["Хеш конфигурации", experiment.run.configHash ?? DASH],
      ["Прогон", `mvlab ${experiment.run.mvlabVersion ?? DASH}, контракт ${experiment.run.contractVersion}, seed ${experiment.run.seed ?? DASH}`],
    ]),
    f?.meta ? h("details", {}, h("summary", {}, "Метаданные прогноза из ledger"), h("pre", {}, JSON.stringify(f.meta, null, 2))) : null,
  );
}

export function overview(data, state, update) {
  if (!data.experiments.length) {
    return empty(
      "Нет ни одного прогона. Метрики не рассчитываются.",
      h("br"),
      "Запустите: node dashboard/serve.mjs --run <каталог отчёта стенда> — или выберите синтетический пример.",
    );
  }
  const experiment = pick(state, data.experiments);
  const set = (key) => (value) => update({ [key]: value });
  const segments = [...new Set(experiment.instruments.map((i) => i.segment).filter(Boolean))];
  const inSegment = experiment.instruments.filter((i) => state.segment === "all" || i.segment === state.segment);
  const rows = filterRows(experiment, state);
  const model = experiment.models.find((m) => m.id === state.model);
  const metrics = modelMetrics(rows, model);
  const comparison = compare(rows, experiment, model.id);
  const open = (row) => detail(experiment, row, model.id);

  const filters = h(
    "div",
    { class: "filters" },
    select("Эксперимент", data.experiments.map((e) => [e.id, e.title]), experiment.id, set("experiment")),
    select("Горизонт", horizonOptions(data.experiments, experiment), experiment.id, set("experiment")),
    select(
      "Сегмент",
      [["all", segments.length ? "все" : "все (разметки нет)"], ...segments.map((s) => [s, SEGMENT_NAMES[s]])],
      state.segment,
      (v) => update({ segment: v, instrument: "all" }),
    ),
    select("Инструмент", [["all", "все"], ...inSegment.map((i) => [i.id, i.id])], state.instrument, set("instrument")),
    select("Модель", experiment.models.map((m) => [m.id, m.baseline ? `${m.id} (baseline)` : m.id]), model.id, set("model")),
    h("label", {}, "С даты", h("input", { type: "date", value: state.from, onchange: (e) => update({ from: e.target.value }) })),
    h("label", {}, "По дату", h("input", { type: "date", value: state.to, onchange: (e) => update({ to: e.target.value }) })),
    select("Интервал", LEVELS.map((l) => [String(l), `${l * 100}%`]), String(state.level), (v) => update({ level: Number(v) })),
  );
  if (!rows.length) return h("div", {}, filters, empty("В выбранном сегменте и интервале нет точек разработки."));

  const reasons = Object.entries(metrics.reasons).map(([k, n]) => `${k}: ${n}`).join(", ");
  const tiles = h(
    "div",
    { class: "tiles" },
    tile("Прогнозов", String(metrics.n), `из ${metrics.nTotal} точек`),
    tile("Доля отказов", pct(metrics.refusalRate, 1), reasons || "отказов нет"),
    tile("MAE, лог ×100", ret(metrics.mae, false), "меньше — лучше"),
    tile("Направление верно", pct(metrics.direction, 1), `по ${metrics.directionN} точкам`, "Знак прогноза совпал со знаком факта.\nНулевые прогнозы и исходы не считаются."),
    ...LEVELS.map((l) => tile(`Покрытие ${l * 100}%`, pct(metrics.coverage[l], 1), `номинал ${l * 100}%`)),
    tile(
      "Brier",
      num(metrics.brier, 4),
      model.calibrated ? "модель калибрована" : "не калиброван",
      "Brier показывается только моделям с подтверждённой калибровкой.",
    ),
  );

  const chartInstrument = state.instrument !== "all" ? state.instrument : rows.some((r) => r.instrument === state.chart) ? state.chart : rows[0].instrument;
  const series = rows.filter((r) => r.instrument === chartInstrument);
  const chart = h(
    "section",
    { class: "card" },
    h("h2", {}, "Прогноз и фактический результат", h("small", {}, `лог-доходность за ${horizonName(experiment.horizon)}, ×100`)),
    state.instrument === "all"
      ? h("div", { class: "filters" }, select("На графике", [...new Set(rows.map((r) => r.instrument))].map((i) => [i, i]), chartInstrument, set("chart")))
      : null,
    h(
      "div",
      { class: "legend" },
      h("span", {}, h("i", { style: "background:var(--predicted)" }), "прогноз (медиана)"),
      h("span", {}, h("i", { style: "background:var(--band)" }), `интервал ${state.level * 100}%`),
      h("span", {}, h("i", { style: "background:var(--actual)" }), "факт"),
      h("span", {}, h("i", { style: "background:var(--warn)" }), "отказ"),
    ),
    forecastChart(series, model.id, state.level, open),
    h("h2", {}, "Абсолютная ошибка", h("small", {}, chartInstrument)),
    errorChart(series, model.id, open),
  );

  const table = h(
    "section",
    { class: "card" },
    h("h2", {}, "Сравнение с baseline", h("small", {}, `общие точки: ${comparison.n}`)),
    comparison.n
      ? h(
          "div",
          { class: "scroll" },
          h(
            "table",
            {},
            h("thead", {}, h("tr", {}, ["модель", "MAE", "напр.", `покр. ${state.level * 100}%`, "Brier", "выигрыш MAE"].map((t) => h("th", { scope: "col" }, t)))),
            h(
              "tbody",
              {},
              comparison.table.map((t) =>
                h(
                  "tr",
                  { class: t.model.id === model.id ? "selected" : null },
                  h("td", {}, t.model.id),
                  h("td", {}, ret(t.mae, false)),
                  h("td", {}, pct(t.direction, 1)),
                  h("td", {}, pct(t.coverage[state.level], 1)),
                  h("td", {}, num(t.brier, 4)),
                  h("td", {}, t.skill === null ? DASH : pct(t.skill, 1)),
                ),
              ),
            ),
          ),
        )
      : empty("Нет дат, на которых прогноз выдали и модель, и все baseline."),
    experiment.horizon.value > 1
      ? h("p", { class: "note" }, "Горизонты соседних точек перекрываются: независимых наблюдений меньше, чем точек.")
      : null,
    h("p", { class: "note" }, "«Выигрыш MAE» = 1 − MAE выбранной модели / MAE эталона. Значимость здесь не проверяется: вердикты выносит стенд."),
  );

  const ledger = experiment.ledger;
  const provenance = h(
    "section",
    { class: "card" },
    h("h2", {}, "Провенанс прогона"),
    definitions([
      ["Версия модели", `${model.id} · ${model.version}`],
      ["Данные", experiment.run.dataSha256?.slice(0, 24) ?? DASH],
      ["Конфигурация", experiment.run.configHash?.slice(0, 24) ?? DASH],
      ["Сформирован", moment(experiment.run.generatedAt)],
      ["Журнал", ledger ? `прогонов на этих данных: ${ledger.entries}, конфигураций: ${ledger.distinctConfigs}, открытий holdout: ${ledger.holdoutOpenings}` : "ledger.jsonl не найден"],
      ["Holdout", `закрыт; строк не показано: ${experiment.holdout.droppedRows}${experiment.holdout.openedInLab ? ". В стенде открывался" : ""}`],
    ]),
  );

  const error = (r) => (r.forecasts[model.id]?.status === "ok" ? Math.abs(r.forecasts[model.id].point - r.actual) : null);
  let list = [...rows];
  if (state.sort === "refused") list = list.filter((r) => r.forecasts[model.id]?.status === "refused");
  list.sort((a, b) => (state.sort === "error" ? (error(b) ?? -1) - (error(a) ?? -1) : b.asOf.localeCompare(a.asOf)));
  const LIMIT = 100;
  const events = h(
    "section",
    { class: "card" },
    h("h2", {}, "Точки прогноза", h("small", {}, `показано ${Math.min(LIMIT, list.length)} из ${list.length}`)),
    h("div", { class: "filters" }, select("Порядок", Object.entries(SORTS), state.sort, set("sort"))),
    list.length
      ? h(
          "div",
          { class: "scroll" },
          h(
            "table",
            {},
            h("thead", {}, h("tr", {}, ["дата", "инструмент", "прогноз", "факт", "|ошибка|", "режим", "отказ"].map((t) => h("th", { scope: "col" }, t)))),
            h(
              "tbody",
              {},
              list.slice(0, LIMIT).map((r) => {
                const f = r.forecasts[model.id];
                return h(
                  "tr",
                  { "data-click": true, onclick: () => open(r) },
                  h("td", {}, h("button", { class: "link", type: "button", "aria-label": `Подробности ${r.instrument} ${day(r.asOf)}` }, day(r.asOf))),
                  h("td", {}, r.instrument),
                  h("td", {}, f?.status === "ok" ? ret(f.point) : DASH),
                  h("td", {}, ret(r.actual)),
                  h("td", {}, ret(error(r), false)),
                  h("td", {}, f?.meta?.regime ?? DASH),
                  h("td", {}, f?.status === "refused" ? f.reason : ""),
                );
              }),
            ),
          ),
        )
      : empty("Отказов в выборке нет."),
  );

  return h("div", {}, filters, tiles, h("div", { class: "grid" }, chart, h("div", { class: "stack" }, table, provenance)), events);
}

import { h, empty, openDialog, definitions, pct, num, SEGMENT_NAMES, DASH } from "../dom.js";
import { analyse, DEFAULTS } from "../lib/anomalies.js";
import { heatmap, episodeChart, heatLevel } from "../charts.js";

export const PARAMS = [
  ["z", "Порог |z|", 1, 6, 0.1],
  ["breadth", "Мин. доля затронутых", 0.1, 1, 0.05],
  ["synchrony", "Мин. синхронность", 0.5, 1, 0.05],
  ["minCoverage", "Мин. coverage", 0.1, 1, 0.05],
  ["lookback", "Окно оценки, сессий", 20, 250, 5],
  ["maxGap", "Разрыв внутри эпизода", 0, 10, 1],
  ["spreadDays", "Окно распространения, дн.", 0, 20, 1],
];
const UNAVAILABLE = { too_few_assets: "мало активов в сегменте", low_coverage: "coverage ниже порога" };
export const arrow = (d) => (d > 0 ? "↑ вверх" : "↓ вниз");
export const recoveryText = (r) =>
  ({ recovered: `${r.sessions} сесс.`, open: "не восстановился к концу ряда", unknown: "неизвестно: пропуск данных" })[r.status];
const spreadText = (e) => (e.spread.length ? e.spread.map((x) => `${SEGMENT_NAMES[x.segment]} ${x.lagDays ? `+${x.lagDays} дн.` : "в тот же день"}`).join(", ") : DASH);
const inRange = (date, state) => (!state.from || date >= state.from) && (!state.to || date <= state.to);

const monday = (date) => {
  const t = Date.parse(date);
  return new Date(t - ((new Date(t).getUTCDay() + 6) % 7) * 86_400_000).toISOString().slice(0, 10);
};

function weekly(segment, weeks) {
  const byWeek = new Map();
  for (const d of segment.days) {
    const key = monday(d.date);
    if (!byWeek.has(key)) byWeek.set(key, []);
    byWeek.get(key).push(d);
  }
  return weeks.map((week) => {
    const days = (byWeek.get(week) ?? []).filter((d) => d.available);
    const worst = days.reduce((a, b) => (!a || b.breadth > a.breadth ? b : a), null);
    return {
      key: week,
      breadth: worst ? worst.breadth : null,
      date: worst?.date,
      text: `${SEGMENT_NAMES[segment.id]} · неделя с ${week}\n${worst ? `макс. доля затронутых ${pct(worst.breadth)} (${worst.date})\ncoverage ${pct(worst.coverage)}` : "недоступно"}`,
    };
  });
}

export function compute(data, state) {
  return analyse(data.market, { ...DEFAULTS, ...state.params });
}

export function episodeDetail(result, e) {
  openDialog(
    `${SEGMENT_NAMES[e.segment]} · ${e.start} — ${e.end} · ${arrow(e.direction)}`,
    definitions([
      ["Длительность", `${e.sessions} сесс.`],
      ["Макс. доля затронутых", pct(e.breadth)],
      ["Макс. синхронность", pct(e.synchrony)],
      ["Макс. |z| актива", num(e.peakZ, 1)],
      ["Движение корзины", pct(e.move, 1)],
      ["Восстановление", recoveryText(e.recovery)],
      ["Начала в других сегментах после", spreadText(e)],
      ["Повторяемость", `${e.repeats.count} эпиз. того же сегмента и направления за всю историю${e.repeats.medianGapDays === null ? "" : `, медианный интервал ${e.repeats.medianGapDays} дн.`}`],
    ]),
    episodeChart(result.segments[e.segment].days, e),
    h("p", { class: "note" }, "Порядок во времени между сегментами не означает, что одно движение вызвало другое."),
    h("p", {}, h("a", { href: "#events", onclick: () => document.getElementById("detail").close(), "data-episode": e.id }, "События вокруг этого эпизода →")),
  );
}

export function anomalies(data, state, update) {
  const controls = h(
    "div",
    { class: "filters" },
    PARAMS.map(([key, label, min, max, step]) =>
      h(
        "label",
        {},
        label,
        h("input", {
          type: "number",
          min,
          max,
          step,
          value: state.params[key] ?? DEFAULTS[key],
          onchange: (e) => {
            const v = e.target.valueAsNumber;
            if (v >= min && v <= max) update({ params: { ...state.params, [key]: v } });
            else e.target.value = state.params[key] ?? DEFAULTS[key];
          },
        }),
      ),
    ),
    h("label", {}, "С даты", h("input", { type: "date", value: state.from, onchange: (e) => update({ from: e.target.value }) })),
    h("label", {}, "По дату", h("input", { type: "date", value: state.to, onchange: (e) => update({ to: e.target.value }) })),
    h("button", { type: "button", onclick: () => update({ params: {} }) }, "Сбросить пороги"),
  );
  if (!data.market) {
    return h("div", {}, empty("Аномалии недоступны: нет рядов по сегментам (market.json, контракт econ-dashboard-market/1). Из отчёта стенда их не восстановить."));
  }
  const result = compute(data, state);
  const episodes = result.episodes.filter((e) => inRange(e.start, state));
  const open = (e) => {
    state.episode = e.id;
    episodeDetail(result, e);
  };

  const cards = h(
    "div",
    { class: "segments" },
    Object.values(result.segments).map((seg) => {
      const days = seg.days.filter((d) => inRange(d.date, state));
      const last = days.at(-1);
      const mine = episodes.filter((e) => e.segment === seg.id);
      return h(
        "section",
        { class: "card tile" },
        h("h2", {}, SEGMENT_NAMES[seg.id], h("small", {}, `${seg.assets} акт.`)),
        seg.status !== "ok"
          ? h("div", { class: "value na" }, `недоступно: ${UNAVAILABLE[seg.status]}`)
          : [
              h("div", { class: "value" }, `${mine.length} эпиз.`),
              h("div", { class: "note" }, last?.available ? `${last.date}: затронуто ${pct(last.breadth)}, синхронность ${pct(last.synchrony)}` : `${last?.date ?? ""}: недоступно`),
              h("div", { class: "note" }, `оценка есть в ${days.filter((d) => d.available).length} из ${days.length} сессий`),
            ],
      );
    }),
  );

  const weeks = [...new Set(Object.values(result.segments).flatMap((s) => s.days.filter((d) => inRange(d.date, state)).map((d) => monday(d.date))))].sort();
  const map = h(
    "section",
    { class: "card", style: "margin-bottom:8px" },
    h("h2", {}, "Breadth по неделям", h("small", {}, "максимальная за неделю доля затронутых активов")),
    h(
      "div",
      { class: "legend" },
      [0, 0.2, 0.4, 0.6, 0.8, 1].map((v) => h("span", {}, h("i", { style: `background:var(--heat-${heatLevel(v)})` }), pct(v))),
      h("span", {}, h("i", { style: "background:repeating-linear-gradient(45deg,var(--axis) 0 2px,transparent 2px 4px)" }), "недоступно"),
    ),
    weeks.length
      ? heatmap(
          Object.values(result.segments).map((seg) => ({ id: seg.id, label: SEGMENT_NAMES[seg.id], cells: weekly(seg, weeks) })),
          weeks,
          (row, cell) => {
            const start = Date.parse(cell.key);
            const hit = result.episodes.find((e) => e.segment === row.id && Date.parse(e.end) >= start && Date.parse(e.start) < start + 7 * 86_400_000);
            if (hit) open(hit);
          },
        )
      : empty("В интервале нет данных."),
  );

  const table = h(
    "section",
    { class: "card" },
    h("h2", {}, "Эпизоды", h("small", {}, `${episodes.length}; начало в выбранном интервале`)),
    episodes.length
      ? h(
          "div",
          { class: "scroll" },
          h(
            "table",
            {},
            h("thead", {}, h("tr", {}, ["начало", "сегмент", "направление", "сесс.", "доля", "синхр.", "движение", "восстановление", "повторов", "затем в сегментах"].map((t) => h("th", { scope: "col", class: t === "затем в сегментах" ? "text" : null }, t)))),
            h(
              "tbody",
              {},
              [...episodes].reverse().map((e) =>
                h(
                  "tr",
                  { "data-click": true, onclick: () => open(e) },
                  h("td", {}, h("button", { class: "link", type: "button" }, e.start)),
                  h("td", {}, SEGMENT_NAMES[e.segment]),
                  h("td", {}, arrow(e.direction)),
                  h("td", {}, String(e.sessions)),
                  h("td", {}, pct(e.breadth)),
                  h("td", {}, pct(e.synchrony)),
                  h("td", {}, pct(e.move, 1)),
                  h("td", {}, recoveryText(e.recovery)),
                  h("td", {}, String(e.repeats.count)),
                  h("td", { class: "text" }, spreadText(e)),
                ),
              ),
            ),
          ),
        )
      : empty("При этих порогах эпизодов нет. Это не значит, что рынок был спокоен в другом смысле."),
  );

  return h(
    "div",
    {},
    h("p", { class: "note" }, "Уровень сегментов, не отдельных бумаг. Пороги предварительные и не откалиброваны. Не прогноз и не сигнал."),
    controls,
    cards,
    map,
    table,
  );
}


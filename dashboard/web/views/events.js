import { h, s, select, empty, tooltip, moment, pct, SEGMENT_NAMES } from "../dom.js";
import { around } from "../lib/events.js";
import { compute, arrow } from "./anomalies.js";

const SHOCKS = { macro: "макростатистика", policy: "денежная/бюджетная политика", geopolitics: "геополитика и пошлины", regulatory: "регулирование", earnings: "отчётности", other: "другое" };
const TIMING = { before: "до начала", same_day: "в день начала: порядок неизвестен", after: "после начала" };
const offset = (e) => (e.timing === "same_day" ? "—" : e.hours < 48 ? `${Math.round(e.hours)} ч` : `${(e.hours / 24).toFixed(1)} дн.`);

function timeline(episode, items, window) {
  const width = 1000;
  const x = (t) => 20 + ((t - (Date.parse(episode.start) - window * 86_400_000)) / (2 * window * 86_400_000)) * (width - 40);
  const start = Date.parse(episode.start);
  return s(
    "svg",
    { viewBox: `0 0 ${width} 70`, role: "img", "aria-label": "Время публикаций относительно начала эпизода; события перечислены в таблице" },
    s("rect", { x: x(start), y: 14, width: x(start + 86_400_000) - x(start), height: 34, fill: "var(--band)" }),
    s("line", { x1: 20, x2: width - 20, y1: 31, y2: 31, stroke: "var(--axis)" }),
    s("line", { x1: x(start), x2: x(start), y1: 8, y2: 52, stroke: "var(--actual)", "stroke-width": 2 }),
    s("text", { x: x(start) + 4, y: 10 }, "начало эпизода"),
    Array.from({ length: 2 * window + 1 }, (_, i) => i - window).map((d) => s("text", { x: x(start + d * 86_400_000), y: 66, "text-anchor": "middle" }, d > 0 ? `+${d} дн.` : d === 0 ? "0" : `${d} дн.`)),
    items.map((e, i) =>
      tooltip(
        s("circle", { cx: x(Date.parse(e.publishedAt)), cy: 31, r: 6, fill: "var(--predicted)", stroke: "var(--surface)", "stroke-width": 2 }),
        `${i + 1}. ${e.title}\n${moment(e.publishedAt)}`,
      ),
    ),
  );
}

export function events(data, state, update) {
  const contract = h(
    "section",
    { class: "card", style: "margin-top:8px" },
    h("h2", {}, "Контракт будущего модуля: econ-dashboard-events/1"),
    h("p", { class: "note" }, "Поля события: id, publishedAt и firstSeenAt (UTC), source, url, title, shockType, segments[]; у набора — dataClass и holdoutStart. Загрузки и разбора новостей здесь нет. Полное описание — dashboard/CONTRACT.md."),
  );
  if (!data.market) return h("div", {}, empty("Нет рядов по сегментам, поэтому нет эпизодов, вокруг которых искать события."), contract);
  const result = compute(data, state);
  if (!result.episodes.length) return h("div", {}, empty("При текущих порогах эпизодов нет."), contract);
  const episode = result.episodes.find((e) => e.id === state.episode) ?? result.episodes.at(-1);
  const picker = h(
    "div",
    { class: "filters" },
    select(
      "Эпизод",
      [...result.episodes].reverse().map((e) => [e.id, `${e.start} · ${SEGMENT_NAMES[e.segment]} · ${arrow(e.direction)} · доля ${pct(e.breadth)}`]),
      episode.id,
      (v) => update({ episode: v }),
    ),
    select("Окно", [["2", "±2 дня"], ["5", "±5 дней"], ["10", "±10 дней"]], String(state.window), (v) => update({ window: Number(v) })),
  );
  const note = h("p", { class: "note" }, "Совпадение во времени — повод проверить связь, а не доказательство причины. Время эпизода известно с точностью до сессии (сутки UTC).");
  if (!data.events) return h("div", {}, picker, empty("Модуль новостей не подключён: events.json нет. Отсутствие событий здесь не означает, что их не было."), note, contract);
  const items = around(episode, data.events.items, state.window);
  return h(
    "div",
    {},
    picker,
    h(
      "section",
      { class: "card" },
      h("h2", {}, "События вокруг эпизода", h("small", {}, `${items.length}`)),
      items.length
        ? [
            timeline(episode, items, state.window),
            h(
              "div",
              { class: "scroll" },
              h(
                "table",
                {},
                h("thead", {}, h("tr", {}, ["№", "опубликовано", "порядок", "разрыв", "тип шока", "сегмент совпадает", "заголовок", "источник"].map((t) => h("th", { scope: "col", class: t === "заголовок" ? "text" : null }, t)))),
                h(
                  "tbody",
                  {},
                  items.map((e, i) =>
                    h(
                      "tr",
                      {},
                      h("td", {}, String(i + 1)),
                      h("td", {}, moment(e.publishedAt)),
                      h("td", {}, TIMING[e.timing]),
                      h("td", {}, offset(e)),
                      h("td", {}, SHOCKS[e.shockType] ?? e.shockType),
                      h("td", {}, e.sameSegment ? "да" : "нет"),
                      h("td", { class: "text" }, e.title),
                      h("td", {}, e.source),
                    ),
                  ),
                ),
              ),
            ),
          ]
        : empty("В этом окне событий в наборе нет."),
      note,
    ),
    contract,
  );
}

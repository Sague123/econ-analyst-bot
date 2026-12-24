import { h, empty, moment, DATA_CLASS_NAMES } from "./dom.js";
import { overview } from "./views/overview.js";
import { anomalies } from "./views/anomalies.js";
import { events } from "./views/events.js";

const VIEWS = { overview, anomalies, events };
const CONTRACT = "econ-dashboard/1";

const state = {
  experiment: "", model: "", segment: "all", instrument: "all", chart: "", from: "", to: "",
  level: 0.8, sort: "date", params: {}, episode: "", window: 5,
};
let data = null;

const view = () => (location.hash.slice(1) in VIEWS ? location.hash.slice(1) : "overview");

/** Плашка описывает данные открытого экрана: у прогона, рядов и событий класс может различаться. */
function sources(experiment) {
  if (view() === "overview") return experiment ? [["прогон", experiment.dataClass]] : [];
  const market = data.market ? [["ряды", data.market.dataClass]] : [];
  return view() === "events" && data.events ? [...market, ["события", data.events.dataClass]] : market;
}

function banner() {
  const experiment = data.experiments.find((e) => e.id === state.experiment) ?? data.experiments[0];
  const shown = sources(experiment);
  const nodes = [];
  if (data.errors.length) nodes.push(h("div", { class: "errors", role: "alert" }, data.errors.map((e) => h("div", {}, `Не загружено: ${e}`))));
  if (!shown.length) {
    nodes.push(h("div", { class: "banner" }, h("span", { class: "badge" }, "НЕТ ДАННЫХ"), h("span", {}, "Holdout закрыт.")));
  } else {
    const synthetic = shown.every(([, c]) => c === "synthetic");
    nodes.push(
      h(
        "div",
        { class: `banner ${synthetic ? "synthetic" : ""}` },
        shown.map(([what, c]) => h("span", { class: "badge warn" }, `${what}: ${DATA_CLASS_NAMES[c]}`)),
        synthetic ? h("span", {}, "Выдуманные или сгенерированные данные: о рынке ничего не говорят.") : null,
        h("span", { class: "badge" }, "Holdout закрыт"),
        view() === "overview" ? h("span", {}, `прогон: ${moment(experiment.run.generatedAt)}`) : null,
        h("span", {}, "Только исследование, не рекомендация."),
      ),
    );
  }
  document.getElementById("status").replaceChildren(...nodes);
}

function render() {
  const name = view();
  for (const a of document.querySelectorAll("nav a")) {
    if (a.hash === `#${name}`) a.setAttribute("aria-current", "page");
    else a.removeAttribute("aria-current");
  }
  const focused = document.activeElement?.closest?.("label")?.firstChild?.textContent;
  document.getElementById("tip").style.display = "none";
  const main = document.getElementById("main");
  main.replaceChildren(VIEWS[name](data, state, update));
  banner();
  // Перерисовка не должна отбирать фокус у фильтра.
  if (focused) [...main.querySelectorAll("label")].find((l) => l.firstChild.textContent === focused)?.lastChild.focus();
}

function update(changes) {
  Object.assign(state, changes);
  render();
}

async function load(source) {
  const main = document.getElementById("main");
  try {
    const response = await fetch(`/api/bundle${source ? `?source=${source}` : ""}`);
    if (!response.ok) throw new Error(await response.text());
    const next = await response.json();
    if (next.contract !== CONTRACT) throw new Error(`контракт ${next.contract}, интерфейс знает ${CONTRACT}`);
    data = next;
  } catch (err) {
    main.replaceChildren(empty(`Не удалось загрузить данные: ${err.message}`));
    return;
  }
  const picker = document.getElementById("source");
  picker.replaceChildren(
    h("option", { value: "runs", disabled: !data.hasRuns }, data.hasRuns ? "прогоны с диска" : "прогоны с диска (не заданы)"),
    h("option", { value: "fixture" }, "синтетический пример"),
    h("option", { value: "empty" }, "пустое состояние"),
  );
  picker.value = data.source;
  Object.assign(state, { experiment: "", episode: "", segment: "all", instrument: "all", from: "", to: "" });
  render();
}

const root = document.documentElement;
document.getElementById("theme").addEventListener("click", () => {
  const dark = root.dataset.theme ? root.dataset.theme === "dark" : matchMedia("(prefers-color-scheme: dark)").matches;
  root.dataset.theme = dark ? "light" : "dark";
});
document.getElementById("source").addEventListener("change", (e) => load(e.target.value));
document.addEventListener("click", (e) => {
  const link = e.target.closest?.("[data-episode]");
  if (link) state.episode = link.dataset.episode;
});
addEventListener("hashchange", () => data && render());
load(new URLSearchParams(location.search).get("source"));

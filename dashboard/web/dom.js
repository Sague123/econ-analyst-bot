// Построение DOM и форматирование. innerHTML не используется: строки из файлов остаются текстом.

const SVG = "http://www.w3.org/2000/svg";

function build(node, attrs, children) {
  for (const [key, value] of Object.entries(attrs ?? {})) {
    if (value === undefined || value === null || value === false) continue;
    if (key.startsWith("on")) node.addEventListener(key.slice(2), value);
    else node.setAttribute(key, value === true ? "" : value);
  }
  node.append(...children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false));
  return node;
}

export const h = (tag, attrs, ...children) => build(document.createElement(tag), attrs, children);
export const s = (tag, attrs, ...children) => build(document.createElementNS(SVG, tag), attrs, children);

export const DASH = "—";
export const SEGMENT_NAMES = { crypto: "Крипто", tech: "Тех. акции", bonds: "Облигации", commodities: "Сырьё" };
export const DATA_CLASS_NAMES = {
  synthetic: "СИНТЕТИЧЕСКИЕ ДАННЫЕ",
  reconstructed: "РЕКОНСТРУИРОВАННАЯ ИСТОРИЯ",
  verified_pit: "ПОДТВЕРЖДЁННЫЕ POINT-IN-TIME",
  unverified: "ПРОИСХОЖДЕНИЕ НЕ ПОДТВЕРЖДЕНО",
};

/** Лог-доходность ×100. */
export const ret = (v, sign = true) => (v === null || v === undefined ? DASH : `${sign && v > 0 ? "+" : ""}${(v * 100).toFixed(2)}`);
export const pct = (v, digits = 0) => (v === null || v === undefined ? DASH : `${(v * 100).toFixed(digits)}%`);
export const num = (v, digits = 2) => (v === null || v === undefined ? DASH : v.toFixed(digits));

const prague = new Intl.DateTimeFormat("ru-RU", { timeZone: "Europe/Prague", dateStyle: "medium", timeStyle: "short" });
/** В данных UTC; Прага — только при показе. */
export const moment = (iso) => (iso ? `${prague.format(new Date(iso))} (Прага)` : DASH);
export const day = (iso) => (iso ? iso.slice(0, 10) : DASH);

export function tooltip(node, text) {
  const tip = document.getElementById("tip");
  node.addEventListener("pointermove", (e) => {
    tip.textContent = typeof text === "function" ? text(e) : text;
    tip.style.display = "block";
    tip.style.left = `${Math.min(e.clientX + 12, innerWidth - tip.offsetWidth - 8)}px`;
    tip.style.top = `${Math.min(e.clientY + 12, innerHeight - tip.offsetHeight - 8)}px`;
  });
  node.addEventListener("pointerleave", () => (tip.style.display = "none"));
  return node;
}

export function select(label, options, value, onchange) {
  const node = h(
    "select",
    { onchange: (e) => onchange(e.target.value), "data-name": label },
    options.map(([v, text, disabled]) => h("option", { value: v, disabled }, text)),
  );
  node.value = value;
  return h("label", {}, label, node);
}

export const empty = (...text) => h("p", { class: "empty" }, ...text);

export function openDialog(title, ...body) {
  const dialog = document.getElementById("detail");
  dialog.replaceChildren(
    h("form", { method: "dialog", style: "float:right" }, h("button", {}, "Закрыть")),
    h("h2", { id: "detail-title", style: "margin:0 0 6px;font-size:15px" }, title),
    ...body.filter(Boolean),
  );
  dialog.showModal();
}

export const definitions = (pairs) => h("dl", {}, pairs.map(([k, v]) => [h("dt", {}, k), h("dd", {}, v)]));
